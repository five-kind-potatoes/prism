"""로그인, 계정, 작업 기록을 실제 DB로 테스트한다. 만든 것은 끝날 때 지운다."""

import os
import uuid
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient
from psycopg.errors import ForeignKeyViolation

from app.auth import BY_TEAM, COOKIES, FILTERED, NEEDED, PERMISSIONS
from app.db import connect
from app.login import MAX_FAILURES, SESSION_HOURS
from app.main import app
from app.passwords import check_password, hash_password

root = TestClient(app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"})


@pytest.fixture(autouse=True)
def password_on():
    """개발자가 콘솔에서 비밀번호 로그인을 꺼 두었어도 시험하는 동안은 켠다."""
    with connect() as conn:
        row = conn.execute("SELECT is_password_on FROM login_settings").fetchone()
        conn.execute("UPDATE login_settings SET is_password_on = true")
    yield
    with connect() as conn:
        conn.execute("UPDATE login_settings SET is_password_on = %s", row)


@pytest.fixture
def keep_admin():
    """시험하는 전체 관리자가 마지막 한 명이 되지 않게 한 명을 더 둔다."""
    with connect() as conn:
        row = conn.execute(
            "INSERT INTO login_accounts (employee_no, name, role)"
            " VALUES (%s, '시험', 'admin') RETURNING id",
            (f"test-{uuid.uuid4()}",),
        ).fetchone()
    yield
    with connect() as conn:
        conn.execute("DELETE FROM login_accounts WHERE id = %s", row)


@pytest.fixture
def make(keep_admin):
    """계정을 만들어 (정보, 비밀번호)를 돌려주는 함수"""
    made = []

    def make(role="employee", login_id=None):
        employee_no = f"test-{uuid.uuid4()}"
        response = root.post(
            "/accounts",
            json={
                "employee_no": employee_no,
                "name": "시험",
                "role": role,
                "login_id": login_id,
            },
        )
        assert response.status_code == 201, response.text
        assert response.headers["Cache-Control"] == "no-store"
        account = response.json()
        made.append(account)
        return account, account.pop("password")

    yield make
    numbers = [account["employee_no"] for account in made]
    with connect() as conn:
        for table in ("login_accounts", "admin_actions"):
            conn.execute(f"DELETE FROM {table} WHERE employee_no = ANY(%s)", (numbers,))
        conn.execute("DELETE FROM login_failures WHERE login_id LIKE 'test-%'")


def log_in(account, password, to="console", **headers):
    """로그인을 시도한 브라우저와 응답"""
    browser = TestClient(app)
    body = {"login_id": account["login_id"], "password": password, "app": to}
    return browser, browser.post("/auth/login", json=body, headers=headers)


def test_비밀번호는_해시로만_저장한다():
    saved = hash_password("비밀번호")
    assert "비밀번호" not in saved
    assert saved != hash_password("비밀번호")
    assert check_password("비밀번호", saved)
    assert not check_password("비밀번호1", saved)


def test_관리자는_로그인하면_콘솔을_쓰고_로그아웃하면_못_쓴다(make):
    account, password = make("admin")
    browser, response = log_in(account, password)
    assert response.status_code == 200
    assert response.json() == {
        "employee_no": account["employee_no"],
        "name": "시험",
        "role": "admin",
        "team": None,
        "position": None,
        "expires_in": SESSION_HOURS * 3600,
        "permissions": dict.fromkeys(PERMISSIONS),
    }
    cookie = response.headers["Set-Cookie"]
    assert "HttpOnly" in cookie and "SameSite=lax" in cookie
    assert browser.get("/teams").status_code == 200

    copied = dict(browser.cookies)
    assert browser.post("/auth/logout?app=console").status_code == 204
    # 쿠키를 베껴 두었어도 서버에서 지웠으므로 통하지 않는다
    assert TestClient(app, cookies=copied).get("/teams").status_code == 401


def test_직원은_챗봇에만_로그인한다(make):
    account, password = make()
    assert log_in(account, password)[1].status_code == 403
    browser, response = log_in(account, password, "chat")
    assert response.status_code == 200
    assert browser.get("/auth/me?app=chat").json()["employee_no"]
    assert browser.get("/teams").status_code == 401


def test_관리자의_챗봇_로그인으로는_콘솔을_쓸_수_없다(make):
    browser, _ = log_in(*make("admin"), "chat")
    token = browser.cookies[COOKIES["chat"]]
    stolen = TestClient(app, cookies={COOKIES["console"]: token})
    assert stolen.get("/teams").status_code == 401


def test_아이디와_비밀번호_중_무엇이_틀렸는지_알려_주지_않는다(make):
    account, _ = make()
    wrong = log_in(account, "wrong", "chat")[1]
    unknown = log_in({"login_id": "no-such-user"}, "wrong", "chat")[1]
    with connect() as conn:
        conn.execute("DELETE FROM login_failures WHERE login_id = 'no-such-user'")
    assert (wrong.status_code, wrong.json()) == (401, unknown.json())
    assert unknown.status_code == 401


def test_여러_번_틀리면_맞는_비밀번호도_잠시_막는다(make):
    account, password = make()
    for _ in range(MAX_FAILURES):
        assert log_in(account, "wrong", "chat")[1].status_code == 401
    response = log_in(account, password, "chat")[1]
    assert response.status_code == 429
    assert int(response.headers["Retry-After"]) > 0

    with connect() as conn:
        conn.execute(
            "UPDATE login_failures SET started_at = now() - interval '1 day'"
            " WHERE login_id = %s",
            (account["employee_no"],),
        )
    assert log_in(account, password, "chat")[1].status_code == 200


def test_사번과_다른_아이디로도_로그인한다(make):
    account, password = make(login_id=f"TEST-{uuid.uuid4()}@example.com")
    assert account["login_id"].endswith("@example.com")
    _, response = log_in(account, password, "chat")
    assert response.json()["employee_no"] == account["employee_no"]
    by_number = {"login_id": account["employee_no"]}
    assert log_in(by_number, password, "chat")[1].status_code == 401


def test_새로고침하면_로그인_시간을_다시_센다(make):
    account, password = make("admin")
    browser, _ = log_in(account, password)

    def set_left(seconds):
        with connect() as conn:
            conn.execute(
                "UPDATE login_sessions SET expires_at = now() + make_interval(secs => %s)"
                " WHERE account_id = %s",
                (seconds, account["id"]),
            )

    set_left(60)
    assert browser.get("/auth/me?app=console").json()["expires_in"] in (59, 60)
    other_site = {"Sec-Fetch-Site": "cross-site"}
    url = "/auth/refresh?app=console"
    assert browser.post(url, headers=other_site).status_code == 403
    response = browser.post(url)
    assert response.json()["expires_in"] == SESSION_HOURS * 3600
    assert f"Max-Age={SESSION_HOURS * 3600}" in response.headers["Set-Cookie"]
    # 끝난 로그인은 되살리지 않는다
    set_left(-1)
    assert browser.post(url).status_code == 401


def test_만료된_로그인은_통하지_않는다(make):
    account, password = make("admin")
    browser, _ = log_in(account, password)
    with connect() as conn:
        conn.execute(
            "UPDATE login_sessions SET expires_at = now() WHERE account_id = %s",
            (account["id"],),
        )
    assert browser.get("/teams").status_code == 401


@pytest.mark.parametrize("change", [{"role": "employee"}, {"is_active": False}])
def test_권한을_내리거나_계정을_끄면_바로_막는다(make, change):
    account, password = make("admin")
    browser, _ = log_in(account, password)
    response = root.patch(f"/accounts/{account['id']}", json=change)
    assert response.json() == account | change
    assert browser.get("/teams").status_code == 401
    assert log_in(account, password)[1].status_code in (401, 403)


def grant(account, *permissions):
    """(권한, 팀 번호 목록 또는 None)을 받아 직원에게 준다."""
    body = [{"permission": p, "team_ids": teams} for p, teams in permissions]
    return root.patch(f"/accounts/{account['id']}", json={"permissions": body})


@pytest.fixture
def two_teams():
    names = [f"권한시험-{uuid.uuid4()}" for _ in range(2)]
    yield [root.post("/teams", json={"name": name}).json() for name in names]
    with connect() as conn:
        conn.execute("DELETE FROM teams WHERE name = ANY(%s)", (names,))


def test_직원은_받은_권한만큼만_콘솔을_쓴다(make, two_teams):
    account, password = make()
    mine, other = (team["id"] for team in two_teams)
    given = grant(account, ("budget.edit", [mine]))
    assert given.status_code == 200, given.text
    # 바꾸기를 주면 같은 팀의 보기도 함께 준다
    assert given.json()["permissions"] == [
        {"permission": "budget.edit", "team_ids": [mine]},
        {"permission": "budget.view", "team_ids": [mine]},
    ]
    browser, response = log_in(account, password)
    assert response.json()["permissions"] == {
        "budget.edit": [mine],
        "budget.view": [mine],
    }

    assert [team["id"] for team in browser.get("/teams").json()] == [mine]
    assert [usage["team_id"] for usage in browser.get("/usage").json()] == [mine]
    limits = {"monthly_budget_usd": "10"}
    changed = browser.patch(f"/teams/{mine}/limits", json=limits)
    assert changed.status_code == 200, changed.text
    for method, path in [
        ("PATCH", f"/teams/{other}/limits"),
        ("GET", f"/teams/{other}/usage"),
        ("GET", f"/teams/{mine}/keys"),
        ("GET", "/keys"),
        ("GET", "/requests"),
        ("GET", "/stats/usage?start=2026-01-01&end=2026-01-02"),
        ("GET", "/models"),
        ("GET", "/accounts"),
        ("GET", "/admin-actions"),
        ("PATCH", f"/accounts/{account['id']}"),
    ]:
        body = limits if method != "GET" else None
        assert browser.request(method, path, json=body).status_code == 403, path

    name = str(uuid.uuid4())
    assert browser.post("/teams", json={"name": name}).status_code == 403

    # 권한을 모두 거두면 콘솔에서 나가고 다시 들어올 수 없다
    assert grant(account).json()["permissions"] == []
    assert browser.get("/teams").status_code == 401
    assert log_in(account, password)[1].status_code == 403


@pytest.fixture
def leader():
    """시험용 직위"""
    position = root.post("/positions", json={"name": f"시험 {uuid.uuid4()}"}).json()
    yield position
    with connect() as conn:
        conn.execute(
            "UPDATE login_accounts SET position_id = NULL WHERE position_id = %s",
            (position["id"],),
        )
        conn.execute("DELETE FROM positions WHERE id = %s", (position["id"],))


def give(position, *permissions):
    """(권한, 회사 전체인지)를 받아 직위에 붙인다."""
    body = [{"permission": p, "is_company": is_all} for p, is_all in permissions]
    path = f"/positions/{position['id']}/permissions"
    return root.put(path, json={"permissions": body})


def test_직위_권한은_팀과_직위를_따라_바뀐다(two_teams, leader, make):
    account, password = make()
    path = f"/accounts/{account['id']}"
    first, second = (team["id"] for team in two_teams)
    given = give(leader, ("budget.edit", False))
    assert [p["permission"] for p in given.json()["permissions"]] == [
        "budget.edit",
        "budget.view",
    ]
    # 팀이 없으면 자기 팀 권한도 없다. 회사 전체로 넓어지면 안 된다
    root.patch(path, json={"position_id": leader["id"]})
    assert log_in(account, password)[1].status_code == 403

    root.patch(path, json={"team_id": first})
    browser, response = log_in(account, password)
    assert response.json()["team"] == two_teams[0]["name"]
    assert response.json()["position"] == leader["name"]
    assert [usage["team_id"] for usage in browser.get("/usage").json()] == [first]

    root.patch(path, json={"team_id": second})
    assert [usage["team_id"] for usage in browser.get("/usage").json()] == [second]

    root.patch(path, json={"position_id": None})
    assert browser.get("/usage").status_code == 401


def test_따로_준_권한은_팀을_옮기면_꺼지고_돌아와도_살아나지_않는다(
    two_teams, leader, make
):
    account, password = make()
    path = f"/accounts/{account['id']}"
    first, second = (team["id"] for team in two_teams)
    root.patch(path, json={"team_id": first})
    grant(account, ("record.view", None))
    # 직위만 바뀌거나 같은 팀을 다시 저장하면 그대로 둔다
    same = root.patch(path, json={"team_id": first, "position_id": leader["id"]})
    assert len(same.json()["permissions"]) == 1
    browser, _ = log_in(account, password)
    assert browser.get("/requests").status_code == 200
    # 콘솔을 거치지 않고 옮겨도 꺼진다
    with connect() as conn:
        for team in (second, first):
            conn.execute(
                "UPDATE login_accounts SET team_id = %s WHERE id = %s",
                (team, account["id"]),
            )
    assert browser.get("/requests").status_code == 401


def test_직위와_따로_준_권한을_더해서_쓴다(two_teams, leader, make):
    account, password = make()
    first, second = (team["id"] for team in two_teams)
    give(leader, ("budget.view", False))
    place = {"team_id": first, "position_id": leader["id"]}
    root.patch(f"/accounts/{account['id']}", json=place)
    grant(account, ("budget.view", [second]))
    browser, _ = log_in(account, password)
    ids = [usage["team_id"] for usage in browser.get("/usage").json()]
    assert ids == [first, second]


def test_쓰고_있는_직위와_팀은_지울_수_없다(two_teams, leader, make):
    account, _ = make()
    place = {"team_id": two_teams[0]["id"], "position_id": leader["id"]}
    root.patch(f"/accounts/{account['id']}", json=place)
    path = f"/positions/{leader['id']}"
    assert root.delete(path).status_code == 409
    with connect() as conn, pytest.raises(ForeignKeyViolation):
        conn.execute("DELETE FROM teams WHERE id = %s", (two_teams[0]["id"],))
    root.patch(f"/accounts/{account['id']}", json={"position_id": None})
    assert root.delete(path).status_code == 204
    assert give(leader).status_code == 404
    assert give(leader, ("model.edit", False)).status_code == 422
    nowhere = {"team_id": 2**62}
    changed = root.patch(f"/accounts/{account['id']}", json=nowhere)
    assert changed.status_code == 422


def test_팀별_목록에는_권한이_있는_팀만_나온다(make, two_teams):
    account, password = make()
    mine, other = (team["id"] for team in two_teams)
    grant(account, *((p, [mine]) for p in BY_TEAM))
    for team in (mine, other):
        body = {"name": "시험", "expires_in_days": 30}
        assert root.post(f"/teams/{team}/keys", json=body).status_code == 201
    with connect() as conn:
        for team in (mine, other):
            conn.execute(
                """
                INSERT INTO request_logs (id, team_id, api_key_id, model_alias,
                                          is_streaming, status_code, latency_ms)
                SELECT gen_random_uuid(), %s, id, 'a', false, 200, 1
                FROM api_keys WHERE team_id = %s
                """,
                (team, team),
            )
            conn.execute(
                "INSERT INTO budget_alerts (team_id, month, budget_usd, used_usd)"
                " VALUES (%s, '2026-12-01', 1, 1)",
                (team,),
            )
    try:
        browser, _ = log_in(account, password)
        name = two_teams[0]["name"]
        assert {key["team_id"] for key in browser.get("/keys").json()} == {mine}
        assert {log["team"] for log in browser.get("/requests").json()} == {name}
        assert browser.get(f"/requests?team_id={other}").json() == []
        assert {a["team"] for a in browser.get("/budget-alerts").json()} == {name}
        assert {s["team_id"] for s in browser.get("/services").json()} == {mine}
        services = {s["team_id"]: s["id"] for s in root.get("/services").json()}
        for team, status in ((mine, 200), (other, 403)):
            path = f"/teams/{team}/services/{services[team]}/limit"
            changed = browser.put(path, json={"monthly_limit_usd": 1})
            assert changed.status_code == status
            path = f"/teams/{team}/employee-limit"
            changed = browser.put(path, json={"default_user_limit_usd": 1})
            assert changed.status_code == status
        # 비용을 다른 팀에 넘기는 일은 전체 관리자만 한다
        path = f"/services/{services[mine]}/billing"
        body = {"billed_to": "user_team"}
        assert browser.put(path, json=body).status_code == 403
        assert browser.get("/employee-limits").json() == []
        today = datetime.now(ZoneInfo("Asia/Seoul")).date()
        stats = browser.get(f"/stats/usage?start={today}&end={today}").json()
        assert [team["name"] for team in stats["teams"]] == [name]
        assert stats["total"]["requests"] == 1
        with connect() as conn:
            hidden = conn.execute(
                "SELECT id FROM request_logs WHERE team_id = %s", (other,)
            ).fetchone()[0]
        assert browser.get(f"/requests/{hidden}").status_code == 404
        assert root.get(f"/requests/{hidden}").status_code == 200
    finally:
        with connect() as conn:
            for table in ("budget_alerts", "request_logs", "api_keys", "services"):
                conn.execute(
                    f"DELETE FROM {table} WHERE team_id = ANY(%s)", ([mine, other],)
                )


def test_회사_전체_권한은_모든_팀에_통한다(make, two_teams):
    account, password = make()
    grant(account, ("key.view", None), ("model.edit", None))
    browser, _ = log_in(account, password)
    ids = {team["id"] for team in browser.get("/teams").json()}
    assert {team["id"] for team in two_teams} <= ids
    assert browser.get("/models").status_code == 200
    path = f"/teams/{two_teams[0]['id']}/keys"
    assert browser.get(path).status_code == 200
    assert browser.post(path, json={"name": "a"}).status_code == 403


def test_줄_수_없는_권한은_거부한다(make, two_teams):
    account, _ = make()
    team = two_teams[0]["id"]
    assert grant(account, ("model.edit", [team])).status_code == 422
    assert grant(account, ("budget.view", [])).status_code == 422
    assert grant(account, ("budget.view", [2**62])).status_code == 422
    assert grant(account, ("accounts.edit", None)).status_code == 422
    admin, _ = make("admin")
    assert grant(admin, ("budget.view", None)).status_code == 422


def test_전체_관리자로_올렸다_내리면_예전_권한이_남지_않는다(make):
    account, _ = make()
    grant(account, ("stats.view", None))
    path = f"/accounts/{account['id']}"
    root.patch(path, json={"role": "admin"})
    assert root.patch(path, json={"role": "employee"}).json()["permissions"] == []


def test_마지막_전체_관리자는_내릴_수_없다(make):
    account, _ = make("admin")
    with connect() as conn:
        others = conn.execute(
            "UPDATE login_accounts SET is_active = false"
            " WHERE role = 'admin' AND is_active AND id <> %s RETURNING id",
            (account["id"],),
        ).fetchall()
    try:
        path = f"/accounts/{account['id']}"
        assert root.patch(path, json={"role": "employee"}).status_code == 409
        assert root.patch(path, json={"is_active": False}).status_code == 409
    finally:
        with connect() as conn:
            conn.execute(
                "UPDATE login_accounts SET is_active = true WHERE id = ANY(%s)",
                ([row[0] for row in others],),
            )


def test_기간을_정한_사용_중지는_마지막_날이_지나면_풀린다(make):
    account, password = make()
    path = f"/accounts/{account['id']}"
    browser, _ = log_in(account, password, "chat")
    today = datetime.now(ZoneInfo("Asia/Seoul")).date()
    off = {"is_active": False, "suspended_through": str(today)}
    changed = root.patch(path, json=off).json()
    assert (changed["is_active"], changed["suspended_through"]) == (False, str(today))
    # 하던 로그인은 바로 끊기고, 마지막 날에도 들어올 수 없다
    assert browser.get("/auth/me?app=chat").status_code == 401
    assert log_in(account, password, "chat")[1].status_code == 401
    # 다른 것을 바꿔도 기간은 그대로다
    changed = root.patch(path, json={"email": f"{account['employee_no']}@a.b"}).json()
    assert changed["suspended_through"] == str(today)

    with connect() as conn:
        conn.execute(
            "UPDATE login_accounts SET suspended_through = %s WHERE id = %s",
            (today - timedelta(days=1), account["id"]),
        )
    # 끊긴 로그인이 되살아나지는 않는다. 새로 로그인하면 된다
    assert browser.get("/auth/me?app=chat").status_code == 401
    browser, response = log_in(account, password, "chat")
    assert response.status_code == 200
    assert browser.get("/auth/me?app=chat").status_code == 200
    listed = next(a for a in root.get("/accounts").json() if a["id"] == account["id"])
    assert (listed["is_active"], listed["suspended_through"]) == (True, None)


def test_사용_중지를_기간_없이_바꾸거나_먼저_풀_수_있다(make):
    account, password = make()
    path = f"/accounts/{account['id']}"
    until = str(datetime.now(ZoneInfo("Asia/Seoul")).date() + timedelta(days=7))
    root.patch(path, json={"is_active": False, "suspended_through": until})
    forever = root.patch(path, json={"is_active": False}).json()
    assert (forever["is_active"], forever["suspended_through"]) == (False, None)
    root.patch(path, json={"is_active": False, "suspended_through": until})
    opened = root.patch(path, json={"is_active": True}).json()
    assert (opened["is_active"], opened["suspended_through"]) == (True, None)
    assert log_in(account, password, "chat")[1].status_code == 200


def test_종료일은_사용_중지할_때_오늘부터_고를_수_있다(make):
    account, _ = make()
    today = datetime.now(ZoneInfo("Asia/Seoul")).date()
    for refused in (
        {"suspended_through": str(today)},
        {"is_active": True, "suspended_through": str(today)},
        {"is_active": False, "suspended_through": str(today - timedelta(days=1))},
    ):
        assert root.patch(f"/accounts/{account['id']}", json=refused).status_code == 422


def test_권한표의_주소는_모두_실제로_있다():
    paths = app.openapi()["paths"]
    for method, path in NEEDED:
        name = path.replace(":path}", "}")
        assert method.lower() in paths[name], path
    assert set(NEEDED.values()) - {""} == set(PERMISSIONS)
    # 팀별 권한이 필요한 주소는 팀 번호가 있거나 목록을 팀으로 거른다
    for (_, path), needed in NEEDED.items():
        if needed in BY_TEAM:
            assert "{team_id}" in path or path in FILTERED, path


def test_비밀번호를_재설정하면_이전_로그인과_비밀번호를_못_쓴다(make):
    account, old = make("admin")
    browser, _ = log_in(account, old)
    new = root.post(f"/accounts/{account['id']}/reset-password").json()["password"]
    assert browser.get("/teams").status_code == 401
    assert log_in(account, old)[1].status_code == 401
    assert log_in(account, new)[1].status_code == 200


def test_여러_명을_한_번에_등록한다(make):
    names = [f"test-{uuid.uuid4().hex[:8]}" for _ in range(3)]
    rows = [{"employee_no": n, "name": "홍길동"} for n in names]
    try:
        # 마지막 줄의 사번이 겹치면 앞의 두 명도 등록하지 않는다
        clash = root.post("/accounts/batch", json={"accounts": [*rows, rows[0]]})
        assert clash.status_code == 409
        assert clash.json()["detail"].startswith("4번째 줄")
        assert "사번" in clash.json()["detail"]
        lost = rows[1] | {"team_id": 2**31 - 1}
        lost = root.post("/accounts/batch", json={"accounts": [rows[0], lost]})
        assert lost.status_code == 422
        assert lost.json()["detail"].startswith("2번째 줄")
        found = {a["employee_no"] for a in root.get("/accounts").json()}
        assert not found & set(names)

        made = root.post("/accounts/batch", json={"accounts": rows})
        assert made.status_code == 201
        assert made.headers["Cache-Control"] == "no-store"
        assert [a["employee_no"] for a in made.json()] == names
        assert len({a["password"] for a in made.json()}) == 3
        last = made.json()[2]
        assert log_in(last, last["password"], "chat")[1].status_code == 200
    finally:
        with connect() as conn:
            conn.execute(
                "DELETE FROM login_accounts WHERE employee_no = ANY(%s)", (names,)
            )


def test_자기_계정은_이메일만_바꿀_수_있다(make):
    account, password = make("admin")
    browser, _ = log_in(account, password)
    path = f"/accounts/{account['id']}"
    email = f"{account['employee_no']}@example.com"
    for refused in ({"is_active": False}, {"role": "employee"}, {"team_id": None}):
        assert browser.patch(path, json=refused).status_code == 409
        assert browser.patch(path, json=refused | {"email": email}).status_code == 409
    changed = browser.patch(path, json={"email": email})
    assert changed.json() == account | {"email": email}


def test_계정은_사번이_겹칠_수_없고_대소문자를_구분하지_않는다(make):
    account, password = make()
    upper = {"employee_no": account["employee_no"].upper(), "name": "a"}
    assert root.post("/accounts", json=upper).status_code == 409
    assert (
        log_in({"login_id": upper["employee_no"]}, password, "chat")[1].status_code
        == 200
    )
    assert password not in root.get("/accounts").text
    assert root.patch(f"/accounts/{2**62}", json={}).status_code == 404


@pytest.mark.parametrize("site", ["cross-site", "same-site"])
def test_다른_사이트가_시킨_요청은_거부한다(make, site):
    account, password = make("admin")
    headers = {"Sec-Fetch-Site": site}
    assert log_in(account, password, **headers)[1].status_code == 403
    browser, _ = log_in(account, password)
    assert browser.get("/teams", headers=headers).status_code == 403


def test_누가_무엇을_바꿨는지_남기고_비밀은_가린다(make):
    account, password = make("admin")
    browser, _ = log_in(account, password)
    browser.get("/teams")
    secret = "sk-test-secret 한글"
    browser.put("/providers/openai/key", json={"key": secret})
    browser.post("/teams", json={"name": "a\x00b"})

    response = browser.get("/admin-actions")
    assert "sk-test-secret" not in response.text
    mine = [
        (a["action"], a["path"], a["details"], a["status_code"])
        for a in response.json()
        if a["employee_no"] == account["employee_no"]
    ]
    assert mine == [
        ("팀 등록", "/teams", {"name": "a\x00b"}, 422),
        ("공급사 키 등록", "/providers/openai/key", {"key": "(가림)"}, 422),
    ]


def test_관리자_토큰으로_한_일은_사람과_구분된다(make):
    account, _ = make()
    first = root.get("/admin-actions?limit=1").json()[0]
    assert (first["employee_no"], first["name"]) == (None, "관리자 토큰")
    assert first["details"]["employee_no"] == account["employee_no"]
    assert first["status_code"] == 201


def test_내가_쓴_금액과_한도는_본인_것만_보인다(make, two_teams):
    account, password = make()
    browser, _ = log_in(account, password, to="chat")
    path = "/auth/me/usage?app=chat"
    assert TestClient(app).get(path).status_code == 401
    assert browser.get(path).json() is None  # 아직 팀이 없다
    team = two_teams[0]["id"]
    place = {"team_id": team}
    try:
        assert root.patch(f"/accounts/{account['id']}", json=place).status_code == 200
        assert browser.get(path).json() == {"used_usd": "0", "limit_usd": None}
        limit = f"/teams/{team}/employees/{account['id']}/limit"
        root.put(limit, json={"monthly_limit_usd": 5})
        assert float(browser.get(path).json()["limit_usd"]) == 5
    finally:
        root.patch(f"/accounts/{account['id']}", json={"team_id": None})


@pytest.mark.parametrize("path", ["/accounts", "/positions", "/admin-actions"])
def test_로그인하지_않으면_계정과_기록을_볼_수_없다(path):
    assert TestClient(app).get(path).status_code == 401
