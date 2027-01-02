"""로그인, 계정, 작업 기록을 실제 DB로 테스트한다. 만든 것은 끝날 때 지운다."""

import os
import re
import uuid
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient
from psycopg.errors import ForeignKeyViolation

from app.action_words import LABELS, SWITCH_LABELS, category_of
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


def assert_no_console(account, password):
    """역할이 없으면 로그인은 되지만 본인의 것 말고는 아무것도 못 쓴다."""
    browser, response = log_in(account, password)
    assert response.status_code == 200
    assert browser.get("/auth/me?app=console").json()["permissions"] == {}
    checked = browser.get("/auth/me?app=console&needs_role=true")
    assert checked.status_code == 403
    assert browser.post("/auth/refresh?app=console").status_code == 200
    assert browser.get("/auth/me/usage?app=console").status_code == 200
    assert browser.get("/teams").status_code == 401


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
    assert_no_console(account, password)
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


def give(account, role, *team_ids):
    """역할을 준다. 조직을 적지 않으면 자기가 속한 조직을 맡는다."""
    body = {"account_ids": [account["id"]], "role": role}
    if team_ids:
        body["team_ids"] = list(team_ids)
    return root.put("/accounts/roles", json=body)


@pytest.mark.parametrize("is_role", [True, False])
def test_역할을_내리거나_계정을_끄면_바로_막는다(make, is_role):
    account, password = make("admin")
    browser, _ = log_in(account, password)
    if is_role:
        changed = give(account, "employee").json()
        assert changed == [account | {"role": "employee"}]
    else:
        path = f"/accounts/{account['id']}"
        changed = root.patch(path, json={"is_active": False}).json()
        assert changed == account | {"is_active": False}
    assert browser.get("/teams").status_code == 401
    if is_role:
        assert_no_console(account, password)
    else:
        assert log_in(account, password)[1].status_code == 401


@pytest.fixture
def two_teams():
    names = [f"권한시험-{uuid.uuid4()}" for _ in range(2)]
    yield [root.post("/teams", json={"name": name}).json() for name in names]
    with connect() as conn:
        conn.execute("DELETE FROM teams WHERE name = ANY(%s)", (names,))


@pytest.fixture
def org():
    """본부 아래 팀, 팀 아래 파트가 있고 옆에 다른 본부가 있다."""
    mark = uuid.uuid4()
    ids = []
    with connect() as conn:
        for name, parent in (("본부", None), ("팀", 0), ("파트", 1), ("옆", None)):
            ids.append(
                conn.execute(
                    "INSERT INTO teams (name, parent_id) VALUES (%s, %s) RETURNING id",
                    (f"{name}-{mark}", None if parent is None else ids[parent]),
                ).fetchone()[0]
            )
    yield ids
    with connect() as conn:
        for team in reversed(ids):
            conn.execute(
                "UPDATE login_accounts SET team_id = NULL WHERE team_id = %s", (team,)
            )
            conn.execute("DELETE FROM teams WHERE id = %s", (team,))


@pytest.mark.usefixtures("free_edits")
def test_예산_관리자는_맡은_조직과_그_아래만_다룬다(make, org):
    account, password = make()
    top, team, part, other = org
    given = give(account, "budget_manager", team)
    assert given.status_code == 200, given.text
    assert given.json()[0]["role"] == "budget_manager"
    assert given.json()[0]["scope_ids"] == [team]
    browser, response = log_in(account, password)
    assert response.json()["role"] == "budget_manager"
    assert {k: sorted(v) for k, v in response.json()["permissions"].items()} == {
        "budget.view": [team, part],
        "budget.edit": [team, part],
        "budget.total": [part],
        "stats.view": [team, part],
    }
    for path in ("/teams", "/usage"):
        key = "id" if path == "/teams" else "team_id"
        assert {row[key] for row in browser.get(path).json()} == {team, part}

    # 맡은 조직에 내려온 예산은 위에서만 바꾸고, 그 안에서 나누는 것은 직접 한다
    for number, status in ((top, 403), (team, 403), (part, 200), (other, 403)):
        path = f"/teams/{number}"
        limits = {"monthly_budget_usd": "10"}
        assert browser.patch(f"{path}/limits", json=limits).status_code == status
        total = {"org_budget_usd": "10"}
        assert browser.put(f"{path}/org-budget", json=total).status_code == status
    for number, status in ((top, 403), (team, 200), (part, 200), (other, 403)):
        body = {"default_user_limit_usd": 1}
        changed = browser.put(f"/teams/{number}/employee-limit", json=body)
        assert changed.status_code == status

    for method, path in [
        ("GET", f"/teams/{top}/usage"),
        ("GET", f"/teams/{team}/keys"),
        ("GET", "/keys"),
        ("GET", "/requests"),
        ("GET", "/models"),
        ("GET", "/accounts"),
        ("PUT", "/accounts/roles"),
        ("GET", "/admin-actions"),
        ("POST", "/teams"),
    ]:
        assert browser.request(method, path).status_code == 403, path

    # 역할을 거두면 콘솔에서 나가고, 다시 로그인해도 쓸 수 없다
    assert give(account, "employee").json()[0]["scope_ids"] == []
    assert browser.get("/teams").status_code == 401
    assert_no_console(account, password)


def test_개발자는_맡은_조직의_키와_사용_기록과_모델을_본다(make, org):
    account, password = make()
    top, _, part, other = org
    give(account, "developer", top)
    browser, _ = log_in(account, password)
    for number, status in ((top, 201), (part, 201), (other, 403)):
        body = {"name": "시험", "expires_in_days": 30}
        made = browser.post(f"/teams/{number}/keys", json=body)
        assert made.status_code == status
    try:
        assert {key["team_id"] for key in browser.get("/keys").json()} == {top, part}
        assert browser.get("/requests").json() == []
        # 직원용 키를 발급할 때 고를 직원. 맡은 조직 사람만 이름으로 나온다
        people = [make()[0] for _ in range(2)]
        for person, team in zip(people, (part, other)):
            root.patch(f"/accounts/{person['id']}", json={"team_id": team})
        assert browser.get("/key-owners").json() == [
            {k: people[0][k] for k in ("id", "employee_no", "name")} | {"team_id": part}
        ]
        assert browser.get("/models").status_code == 200
        assert browser.post("/models", json={}).status_code == 403
        assert browser.get("/usage").status_code == 403
        assert browser.get("/stats/usage").status_code == 403
        limits = {"monthly_budget_usd": "10"}
        changed = browser.patch(f"/teams/{part}/limits", json=limits)
        assert changed.status_code == 403
    finally:
        with connect() as conn:
            for table in ("api_keys", "services"):
                conn.execute(f"DELETE FROM {table} WHERE team_id = ANY(%s)", (org,))


def test_조직_관리자는_예산과_키를_함께_다루지만_파일은_못_올린다(make, org):
    account, password = make()
    top, team, part, other = org
    assert give(account, "org_manager", team).json()[0]["role"] == "org_manager"
    browser, response = log_in(account, password)
    mine = [team, part]
    permissions = response.json()["permissions"]
    assert permissions.pop("model.view") is None  # 모델은 회사가 함께 쓴다
    assert {k: sorted(v) for k, v in permissions.items()} == {
        "budget.view": mine,
        "budget.edit": mine,
        "budget.total": [part],  # 자기에게 내려온 예산은 스스로 올리지 못한다
        "stats.view": mine,
        "key.view": mine,
        "key.edit": mine,
        "record.view": mine,
    }
    for number, status in ((team, 200), (part, 200), (top, 403), (other, 403)):
        body = {"default_user_limit_usd": 1}
        changed = browser.put(f"/teams/{number}/employee-limit", json=body)
        assert changed.status_code == status
        assert browser.get(f"/teams/{number}/keys").status_code == status
    for path in ("/keys", "/requests", "/models", "/usage"):
        assert browser.get(path).status_code == 200, path
    for method, path in (
        ("GET", "/accounts"),
        ("PUT", "/accounts/roles"),
        ("GET", "/admin-actions"),
        ("GET", "/guardrails"),
        ("POST", "/models"),
        ("POST", "/teams"),
    ):
        assert browser.request(method, path).status_code == 403, path
    # 회사 전체를 맡아도 재무 시스템의 예산은 올리지 못한다
    with connect() as conn:
        roots = conn.execute("SELECT id FROM teams WHERE parent_id IS NULL").fetchall()
    give(account, "org_manager", *(row[0] for row in roots))
    assert browser.post("/budgets/import/preview", json={}).status_code == 403


def test_맡은_조직_아래에_새_팀이_생기면_바로_보인다(make, org):
    account, password = make()
    top, team, part, other = org
    give(account, "budget_manager", top, part)
    browser, response = log_in(account, password)
    # 위와 아래를 함께 맡아도 아래 조직의 예산은 바꿀 수 있다
    assert sorted(response.json()["permissions"]["budget.total"]) == [team, part]
    with connect() as conn:
        conn.execute("UPDATE teams SET parent_id = %s WHERE id = %s", (part, other))
    seen = {usage["team_id"] for usage in browser.get("/usage").json()}
    assert seen == {top, team, part, other}


def test_여러_사람에게_각자_속한_조직의_역할을_준다(make, org):
    people = [make()[0] for _ in range(3)]
    for account, team in zip(people, org):
        root.patch(f"/accounts/{account['id']}", json={"team_id": team})
    ids = [account["id"] for account in people]
    body = {"account_ids": ids, "role": "budget_manager"}
    changed = root.put("/accounts/roles", json=body).json()
    assert {a["id"]: a["scope_ids"] for a in changed} == {
        number: [team] for number, team in zip(ids, org)
    }
    # 한 명이라도 속한 조직이 없으면 아무도 바꾸지 않는다
    lonely, _ = make()
    body = {"account_ids": [*ids, lonely["id"]], "role": "developer"}
    refused = root.put("/accounts/roles", json=body)
    assert refused.status_code == 422 and lonely["name"] in refused.json()["detail"]
    after = {a["id"]: a["role"] for a in root.get("/accounts").json()}
    assert {after[number] for number in ids} == {"budget_manager"}


@pytest.fixture
def position():
    """시험용 직위"""
    made = root.post("/positions", json={"name": f"시험 {uuid.uuid4()}"}).json()
    yield made
    with connect() as conn:
        conn.execute(
            "UPDATE login_accounts SET position_id = NULL WHERE position_id = %s",
            (made["id"],),
        )
        conn.execute("DELETE FROM positions WHERE id = %s", (made["id"],))


def test_직위만으로는_콘솔에_들어올_수_없다(make, org):
    account, password = make()
    positions = {p["name"]: p["id"] for p in root.get("/positions").json()}
    assert list(positions)[:5] == ["CEO", "본부장", "실장", "팀장", "팀원"]
    place = {"team_id": org[0], "position_id": positions["CEO"]}
    assert root.patch(f"/accounts/{account['id']}", json=place).is_success
    assert_no_console(account, password)


def test_역할은_팀을_옮기면_꺼지고_돌아와도_살아나지_않는다(make, org, position):
    account, password = make()
    path = f"/accounts/{account['id']}"
    first, second = org[0], org[3]
    root.patch(path, json={"team_id": first})
    give(account, "developer")
    # 직위만 바뀌거나 같은 팀을 다시 저장하면 그대로 둔다
    place = {"team_id": first, "position_id": position["id"]}
    assert root.patch(path, json=place).json()["role"] == "developer"
    browser, response = log_in(account, password)
    assert response.json()["position"] == position["name"]
    assert browser.get("/requests").status_code == 200
    # 콘솔을 거치지 않고 옮겨도 꺼진다
    with connect() as conn:
        for team in (second, first):
            conn.execute(
                "UPDATE login_accounts SET team_id = %s WHERE id = %s",
                (team, account["id"]),
            )
    assert browser.get("/requests").status_code == 401


def test_쓰고_있는_직위와_팀은_지울_수_없다(two_teams, position, make):
    account, _ = make()
    place = {"team_id": two_teams[0]["id"], "position_id": position["id"]}
    root.patch(f"/accounts/{account['id']}", json=place)
    path = f"/positions/{position['id']}"
    assert root.delete(path).status_code == 409
    with connect() as conn, pytest.raises(ForeignKeyViolation):
        conn.execute("DELETE FROM teams WHERE id = %s", (two_teams[0]["id"],))
    root.patch(f"/accounts/{account['id']}", json={"position_id": None})
    assert root.delete(path).status_code == 204
    nowhere = {"team_id": 2**62}
    changed = root.patch(f"/accounts/{account['id']}", json=nowhere)
    assert changed.status_code == 422


def test_팀별_목록에는_맡은_팀만_나온다(make, two_teams):
    (account, password), (developer, secret) = make(), make()
    mine, other = (team["id"] for team in two_teams)
    give(account, "budget_manager", mine)
    give(developer, "developer", mine)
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
            conn.execute(
                "INSERT INTO usage_alerts (team_id, day, used_usd)"
                " VALUES (%s, '2026-12-01', 1)",
                (team,),
            )
    try:
        browser, _ = log_in(account, password)
        coder, _ = log_in(developer, secret)
        name = two_teams[0]["name"]
        assert {key["team_id"] for key in coder.get("/keys").json()} == {mine}
        assert {log["team"] for log in coder.get("/requests").json()} == {name}
        assert coder.get(f"/requests?team_id={other}").json() == []
        alerts = browser.get("/budget-alerts").json()
        assert [(a["team"], a["is_org"]) for a in alerts] == [(name, False)]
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
        # 답변을 저장하는 설정도 마찬가지다
        path = f"/services/{services[mine]}"
        body = {"answer_reuse": "same"}
        assert browser.put(f"{path}/saving", json=body).status_code == 403
        assert browser.post(f"{path}/saved-answers/clear").status_code == 403
        assert [a["team"] for a in browser.get("/usage-alerts").json()] == [name]
        assert browser.get("/employee-limits").json() == []
        today = datetime.now(ZoneInfo("Asia/Seoul")).date()
        stats = browser.get(f"/stats/usage?start={today}&end={today}").json()
        assert [team["name"] for team in stats["teams"]] == [name]
        assert stats["total"]["requests"] == 1
        with connect() as conn:
            hidden = conn.execute(
                "SELECT id FROM request_logs WHERE team_id = %s", (other,)
            ).fetchone()[0]
        assert coder.get(f"/requests/{hidden}").status_code == 404
        assert root.get(f"/requests/{hidden}").status_code == 200
    finally:
        with connect() as conn:
            for table in (
                "budget_alerts",
                "usage_alerts",
                "request_logs",
                "api_keys",
                "services",
            ):
                conn.execute(
                    f"DELETE FROM {table} WHERE team_id = ANY(%s)", ([mine, other],)
                )


def test_줄_수_없는_역할은_거부한다(make, two_teams):
    account, _ = make()
    team = two_teams[0]["id"]
    for role in ("admin", "employee", "owner"):
        assert give(account, role, team).status_code == 422
    assert give(account, "developer", 2**62).status_code == 422
    assert give({"id": 2**62}, "developer", team).status_code == 404
    path = f"/accounts/{account['id']}"
    assert root.patch(path, json={"role": "admin"}).status_code == 422
    assert root.patch(path, json={}).json() == account


def test_전체_관리자로_올렸다_내리면_예전_역할이_남지_않는다(make, two_teams):
    account, _ = make()
    give(account, "developer", two_teams[0]["id"])
    assert give(account, "admin").json()[0]["scope_ids"] == []
    after = give(account, "employee").json()[0]
    assert (after["role"], after["scope_ids"]) == ("employee", [])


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
        assert give(account, "employee").status_code == 409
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
    for refused in ({"is_active": False}, {"team_id": None}):
        assert browser.patch(path, json=refused).status_code == 409
        assert browser.patch(path, json=refused | {"email": email}).status_code == 409
    body = {"account_ids": [account["id"]], "role": "employee"}
    assert browser.put("/accounts/roles", json=body).status_code == 409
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


def test_작업_기록에_작업한_사람의_부서가_보인다(org, make):
    account, password = make("admin")
    browser, _ = log_in(account, password)
    root.patch(f"/accounts/{account['id']}", json={"team_id": org[0]})
    browser.post("/teams", json={"name": "a\x00b"})
    mine, by_token = root.get("/admin-actions?limit=2").json()
    assert mine["team"].startswith("본부-")
    assert by_token["team"] is None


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
        assert browser.get(path).json() == {
            "used_usd": "0",
            "limit_usd": None,
            "used_percent": None,
            "services": [],
        }
        limit = f"/teams/{team}/employees/{account['id']}/limit"
        root.put(limit, json={"monthly_limit_usd": 5})
        assert float(browser.get(path).json()["limit_usd"]) == 5
    finally:
        root.patch(f"/accounts/{account['id']}", json={"team_id": None})


@pytest.mark.parametrize("path", ["/accounts", "/positions", "/admin-actions"])
def test_로그인하지_않으면_계정과_기록을_볼_수_없다(path):
    assert TestClient(app).get(path).status_code == 401


def test_보안_관리자는_회사_전체의_보안을_맡는다(make, two_teams):
    account, password = make()
    # 소속 팀이 없어도 받을 수 있고, 맡을 조직은 고를 수 없다
    assert give(account, "security_admin", two_teams[0]["id"]).status_code == 422
    [given] = give(account, "security_admin").json()
    assert (given["role"], given["scope_ids"]) == ("security_admin", [])
    browser, response = log_in(account, password)
    assert response.json()["permissions"] == {
        "security.edit": None,
        "security_record.view": None,
        "guardrail.edit": None,
        "record.view": None,
        "key.view": None,
        "policy.view": None,
        "policy.edit": None,
    }
    for path in (
        "/policies",
        "/policies/applied",
        "/policies/changes",
        "/security",
        "/security/reviews",
        "/guardrails",
        "/guardrails/items",
        "/guardrails/changes",
        "/requests",
        "/keys",
    ):
        assert browser.get(path).status_code == 200, path
    # 권한은 통과하고, 없는 가드레일이라 거부된다
    assert browser.delete(f"/guardrails/{2**62}?reason=x").status_code == 404
    for path in ("/admin-actions", "/stats/usage", "/usage", "/accounts"):
        assert browser.get(path).status_code == 403, path


def test_감사자는_회사_전체를_보기만_한다(make, two_teams):
    account, password = make()
    assert give(account, "auditor").status_code == 200
    browser, _ = log_in(account, password)
    for path in (
        "/admin-actions",
        "/security/reviews",
        "/guardrails/changes",
        "/policies",
        "/policies/applied",
        "/policies/changes",
        "/policies/guardrails",
        "/security-exceptions",
        "/requests",
        "/usage",
        "/services",
        "/employee-limits",
        "/budget-requests",
        "/budget-alerts",
        "/stats/usage?start=2026-01-01&end=2026-01-02",
    ):
        assert browser.get(path).status_code == 200, path
    ids = {team["id"] for team in browser.get("/teams").json()}
    assert {team["id"] for team in two_teams} <= ids
    for path in ("/security", "/guardrails", "/keys", "/accounts"):
        assert browser.get(path).status_code == 403, path
    # 바꾸는 주소는 하나도 쓸 수 없다. 내보내기는 바꾸는 것이 없고 기록만 남긴다
    for method, path in NEEDED:
        if method != "GET" and path != "/exports":
            url = path.replace(":path", "").format(
                **dict.fromkeys(
                    ("team_id", "key_id", "account_id", "service_id"),
                    two_teams[0]["id"],
                ),
                **dict.fromkeys(
                    (
                        "request_id",
                        "review_id",
                        "guardrail_id",
                        "policy_id",
                        "item_id",
                        "exception_id",
                        "server_id",
                        "perm_id",
                    ),
                    1,
                ),
                alias="a",
                provider="p",
                model="m",
            )
            assert browser.request(method, url).status_code == 403, (method, path)


def test_작업_기록은_주소_대신_대상과_내용을_알려준다(make, two_teams):
    account, _ = make()
    team = two_teams[0]["id"]
    path = f"/teams/{team}/employees/{account['id']}/limit"
    root.put(path, json={"monthly_limit_usd": 20.5})
    root.patch(f"/accounts/{account['id']}", json={"team_id": None})
    root.put(path, json={"monthly_limit_usd": "1e999999"})
    root.post(f"/security-exceptions/{10**17}/approve", json={"start_on": "내일"})
    root.post(
        f"/security-exceptions/{10**17}/approve",
        json={
            "sends_to": "external",
            "start_on": "2020-01-01",
            "end_on": "2020-01-07",
        },
    )
    root.put("/accounts/roles", json=[1])

    # 지워진 신청의 번호를 직원 번호로 잘못 읽지 않게 한다
    gone = f"보안 예외 신청 {10**17}번"
    found = root.get("/admin-actions?limit=6").json()
    assert [(a["target"], a["facts"], a["failure"]) for a in reversed(found)] == [
        ("시험", [["월 한도", "$20.50"]], "대상 없음"),
        ("시험", [["팀", "없음"]], None),
        ("시험", [["월 한도", "1e999999"]], "입력값 오류"),
        (gone, [["시작일", "내일"]], "입력값 오류"),
        (
            gone,
            [["보낼 곳", "외부 AI"], ["기간", "2020년 1월 1일~7일"]],
            "대상 없음",
        ),
        (None, [], "입력값 오류"),
    ]
    assert found[0]["path"] == "/accounts/roles"  # 원본도 그대로 준다
    assert [a["label"] for a in reversed(found)] == [
        *("직원 한도 변경", "계정 변경", "직원 한도 변경"),
        *("보안 예외 승인", "보안 예외 승인", "역할 변경"),
    ]
    assert found[-1]["summary"] == "월 $20.50"
    assert found[-1]["target_kind"] == "직원"
    assert found[1]["target_kind"] == "보안 예외 신청"
    assert [a["category"] for a in reversed(found)] == [
        *("예산", "조직", "예산", "보안", "보안", "조직"),
    ]
    # 나눠 받아도 빠지거나 겹치지 않는다
    rest = root.get(f"/admin-actions?limit=4&before={found[1]['id']}").json()
    assert rest == found[2:]


def test_작업_이름에_켰는지_껐는지를_적는다(make):
    account, _ = make()
    path = f"/accounts/{account['id']}"
    for is_active in (False, True):
        root.patch(path, json={"is_active": is_active})
    found = root.get("/admin-actions?limit=2").json()
    assert [(a["label"], a["facts"]) for a in found] == [
        ("계정 중지 해제", []),
        ("계정 중지", []),
    ]


def test_기록에_남는_작업은_모두_분류가_있다():
    paths = app.openapi()["paths"]
    changing = [
        path.replace("{provider}", "openai").replace("{model}", "gpt")
        for path, works in paths.items()
        if works.keys() - {"get"} and not path.startswith("/auth/")
    ]
    missing = [
        path for path in changing if category_of(re.sub(r"{\w+}", "1", path)) == "기타"
    ]
    assert missing == []


def test_짧은_작업_이름은_지금_있는_작업에만_붙인다():
    """작업 이름이 바뀌면 여기서 알 수 있다."""
    paths = app.openapi()["paths"].values()
    names = {work["summary"] for path in paths for work in path.values()}
    assert (LABELS.keys() | SWITCH_LABELS.keys()) <= names
