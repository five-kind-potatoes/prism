"""보안총괄의 처리할 일과 판단을 실제 DB로 테스트한다. 만든 것은 끝날 때 지운다."""

import json
import os
import uuid
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from app.auth import COOKIES, token_hash
from app.db import connect
from app.login import MAX_FAILURES
from app.main import app

root = TestClient(app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"})


@pytest.fixture
def employee():
    """직원 하나와 팀, 키. (사번, 계정 번호, 팀 번호, 키 번호)"""
    no = f"test-{uuid.uuid4().hex[:12]}"
    with connect() as conn:
        is_on = conn.execute("SELECT is_password_on FROM login_settings").fetchone()
        conn.execute("UPDATE login_settings SET is_password_on = true")
        team = conn.execute(
            "INSERT INTO teams (name) VALUES (%s) RETURNING id", (no,)
        ).fetchone()[0]
        key = conn.execute(
            "INSERT INTO api_keys (team_id, name, key_prefix, key_hash)"
            " VALUES (%s, '시험 서비스', 'test', sha256(%s)) RETURNING id",
            (team, no.encode()),
        ).fetchone()[0]
    made = root.post(
        "/accounts", json={"employee_no": no, "name": "홍길동", "team_id": team}
    ).json()
    yield no, made["id"], team, key
    with connect() as conn:
        conn.execute("UPDATE login_settings SET is_password_on = %s", is_on)
        conn.execute(
            "DELETE FROM security_reviews WHERE person = %s OR task_id LIKE %s",
            (no, f"info:service/{key}:%"),
        )
        conn.execute("DELETE FROM request_logs WHERE team_id = %s", (team,))
        conn.execute("DELETE FROM mcp_call_logs WHERE team_id = %s", (team,))
        conn.execute("DELETE FROM login_failures WHERE login_id = %s", (no,))
        conn.execute("DELETE FROM login_accounts WHERE id = %s", (made["id"],))
        conn.execute("DELETE FROM api_keys WHERE id = %s", (key,))
        conn.execute("DELETE FROM teams WHERE id = %s", (team,))


@pytest.fixture
def no_card_check():
    """카드번호 검사를 뺀다. 끝나면 처음대로 돌려놓는다."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT guardrail_id, item_id, action FROM guardrail_members"
            " JOIN guardrail_items ON id = item_id WHERE built_in = 'card'"
        ).fetchall()
        conn.execute(
            "UPDATE guardrail_members SET action = 'log' WHERE item_id = ANY(%s)",
            ([item_id for _, item_id, _ in rows],),
        )
    yield
    with connect() as conn:
        for guardrail_id, item_id, action in rows:
            conn.execute(
                "UPDATE guardrail_members SET action = %s"
                " WHERE guardrail_id = %s AND item_id = %s",
                (action, guardrail_id, item_id),
            )
        conn.execute("DELETE FROM security_reviews WHERE task_id = 'guard:card'")
        conn.execute("DELETE FROM guardrail_changes WHERE summary = '카드번호 변경'")


def block(employee, count, user=..., days_ago=0):
    no, _, team, key = employee
    # 자정 근처에 시험해도 같은 날이 되게 시각을 하나로 맞춘다
    with connect() as conn:
        for _ in range(count):
            conn.execute(
                """
                INSERT INTO request_logs
                    (id, team_id, api_key_id, task_name, user_id, model_alias,
                     is_streaming, status_code, error_code, personal_info, latency_ms,
                     created_at)
                VALUES (%s, %s, %s, '문서 작성', %s, 'test', false, 400,
                    'personal_info_blocked', %s, 1,
                    clock_timestamp() - make_interval(days => %s))
                """,
                (
                    uuid.uuid4(),
                    team,
                    key,
                    no if user is ... else user,
                    json.dumps({"주민등록번호": 2}),
                    days_ago,
                ),
            )


def block_mcp(employee, error):
    no, _, team, key = employee
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO mcp_call_logs (id, team_id, api_key_id, user_id, server_name,
                tool_name, status, error_code, personal_info, created_at)
            VALUES (%s, %s, %s, %s, 'github', 'get_issue', 'blocked_guardrail', %s,
                '{"카드번호": 1}', clock_timestamp())
            """,
            (uuid.uuid4(), team, key, no, error),
        )


def tasks(word):
    found = root.get("/security").json()["tasks"]
    return [task for task in found if word in task["id"]]


def review(task, result, **more):
    return root.post(
        "/security/reviews",
        json={"task_id": task["id"], "seen_until": task["at"], "result": result} | more,
    )


def test_하루에_세_번_막히면_처리할_일이_된다(employee):
    block(employee, 2)
    assert tasks(employee[0]) == []
    block(employee, 1)
    (task,) = tasks(employee[0])
    assert task["title"] == "홍길동 주민등록번호 3회 차단"
    assert (task["level"], task["count"], task["month_count"]) == ("주의", 3, 3)
    assert task["place"] == employee[0]
    assert task["is_active"]
    assert task["hits"][0]["task_name"] == "문서 작성"
    assert task["hits"][0]["kinds"] == {"주민등록번호": 2}
    block(employee, 2)
    assert tasks(employee[0])[0]["level"] == "심각"


def test_다른_날에_막힌_것은_합치지_않고_최근_30일에만_센다(employee):
    block(employee, 2)
    block(employee, 2, days_ago=3)
    block(employee, 5, days_ago=40)
    assert tasks(employee[0]) == []
    block(employee, 1)
    assert tasks(employee[0])[0]["month_count"] == 5


def test_직원을_모르면_서비스로_모으고_계정을_중지할_수_없다(employee):
    block(employee, 3, user=None)
    (task,) = tasks(f"service/{employee[3]}:")
    assert task["title"] == "시험 서비스 주민등록번호 3회 차단"
    assert task["account_id"] is None
    assert review(task, "계정 중지", reason="시험").status_code == 409
    assert tasks(f"service/{employee[3]}:"), "실패한 처리는 기록하지 않는다"


def test_판단을_남기면_빠지고_또_막히면_다시_나온다(employee):
    block(employee, 3)
    (task,) = tasks(employee[0])
    done = review(task, "확인 완료")
    assert done.status_code == 201, done.text
    assert done.json()["task"]["title"] == task["title"]
    assert done.json()["name"] == "관리자 토큰"
    assert tasks(employee[0]) == []
    assert review(task, "확인 완료").status_code == 409, "두 번 처리하지 못한다"
    block(employee, 3)
    (again,) = tasks(employee[0])
    assert (again["count"], again["past_reviews"]) == (3, 1)


def test_화면을_연_뒤에_막힌_것은_판단에_넣지_않는다(employee):
    block(employee, 3)
    (task,) = tasks(employee[0])
    block(employee, 3)
    assert review(task, "확인 완료").json()["task"]["count"] == 3
    assert tasks(employee[0])[0]["count"] == 3


def test_다시_열면_처리할_일로_돌아온다(employee):
    block(employee, 3)
    (task,) = tasks(employee[0])
    done = review(task, "확인 완료").json()
    assert done["can_reopen"]
    reopened = root.post(f"/security/reviews/{done['id']}/reopen")
    assert reopened.status_code == 201, reopened.text
    assert tasks(employee[0])[0]["count"] == 3
    assert root.post(f"/security/reviews/{done['id']}/reopen").status_code == 409
    results = [
        r["result"]
        for r in root.get("/security/reviews").json()
        if r["task"]["id"] == task["id"]
    ]
    assert results == ["다시 열기", "확인 완료"]
    # 나눠 받아도 빠지지 않는다
    found = root.get("/security/reviews?limit=2").json()
    rest = root.get(f"/security/reviews?limit=1&before={found[0]['id']}").json()
    assert rest == found[1:]


def test_팝업에서_계정을_중지하면_실제_계정이_멈춘다(employee):
    block(employee, 3)
    (task,) = tasks(employee[0])
    today = datetime.now(ZoneInfo("Asia/Seoul")).date()
    end = str(today + timedelta(days=2))
    past = str(today - timedelta(days=1))
    assert review(task, "계정 중지").status_code == 422, "사유가 있어야 한다"
    late = review(task, "계정 중지", reason="시험", suspended_through=past)
    assert late.status_code == 422
    done = review(task, "계정 중지", reason="반복 입력", suspended_through=end)
    assert done.status_code == 201, done.text
    assert (done.json()["reason"], done.json()["suspended_through"]) == (
        "반복 입력",
        end,
    )
    assert not done.json()["can_reopen"]
    account = next(a for a in root.get("/accounts").json() if a["id"] == employee[1])
    assert (account["is_active"], account["suspended_through"]) == (False, end)


def test_마지막_전체_관리자는_중지하지_못하고_기록도_남지_않는다(employee):
    with connect() as conn:
        others = conn.execute(
            "UPDATE login_accounts SET is_active = false"
            " WHERE role = 'admin' AND is_active RETURNING id"
        ).fetchall()
    try:
        body = {"account_ids": [employee[1]], "role": "admin"}
        assert root.put("/accounts/roles", json=body).status_code == 200
        block(employee, 3)
        (task,) = tasks(employee[0])
        assert review(task, "계정 중지", reason="시험").status_code == 409
        assert len(tasks(employee[0])) == 1
    finally:
        with connect() as conn:
            conn.execute(
                "UPDATE login_accounts SET is_active = true WHERE id = ANY(%s)",
                ([row[0] for row in others],),
            )


def test_로그인이_잠기면_처리할_일이_된다(employee):
    client = TestClient(app)
    body = {"login_id": employee[0], "password": "wrong", "app": "chat"}
    for _ in range(MAX_FAILURES - 1):
        assert client.post("/auth/login", json=body).status_code == 401
    assert tasks(f"login:{employee[1]}:") == []
    client.post("/auth/login", json=body)
    assert client.post("/auth/login", json=body).status_code == 429
    (task,) = tasks(f"login:{employee[1]}:")
    assert task["title"] == f"홍길동 로그인 {MAX_FAILURES}회 실패"
    assert task["level"] == "주의"
    assert review(task, "꺼진 상태 유지").status_code == 422
    assert review(task, "확인 완료").status_code == 201
    assert tasks(f"login:{employee[1]}:") == []


def test_없는_아이디로_틀린_것은_남기지_않는다():
    login_id = f"none-{uuid.uuid4().hex[:8]}"
    with connect() as conn:
        before = conn.execute("SELECT count(*) FROM login_locks").fetchone()
    body = {"login_id": login_id, "password": "wrong", "app": "chat"}
    for _ in range(MAX_FAILURES + 1):
        TestClient(app).post("/auth/login", json=body)
    with connect() as conn:
        assert conn.execute("SELECT count(*) FROM login_locks").fetchone() == before
        conn.execute("DELETE FROM login_failures WHERE login_id = %s", (login_id,))


def test_기본_검사가_꺼지면_처리할_일이_되고_꺼_둘_수_있다(no_card_check):
    assert "카드번호 기록만 함" in root.get("/security").json()["off_checks"]
    (task,) = tasks("guard:card")
    assert (task["title"], task["level"]) == ("카드번호 검사 기록만 함", "심각")
    assert review(task, "확인 완료").status_code == 422
    done = review(task, "꺼진 상태 유지").json()
    assert done["can_reopen"]
    assert tasks("guard:card") == []
    with connect() as conn:
        conn.execute(
            "INSERT INTO guardrail_changes (guardrail_id, guardrail, summary, name)"
            " VALUES (0, '시험', '카드번호 변경', '시험')"
        )
    assert len(tasks("guard:card")) == 1, "그 뒤에 또 바꾸면 다시 확인한다"


def test_가드레일마다_항목_수를_알려_준다():
    shown = root.get("/security").json()["guardrails"]
    saved = root.get("/guardrails").json()
    items = root.get("/guardrails/items").json()
    ai = [item["id"] for item in items if item["method"] == "ai"]
    assert [(g["name"], g["checks"] + g["log_only"]) for g in shown] == [
        (g["name"], sum(i["id"] not in ai for i in g["items"])) for g in saved
    ]


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/security"),
        ("GET", "/security/reviews"),
        ("POST", "/security/reviews"),
        ("POST", "/security/reviews/1/reopen"),
    ],
)
def test_전체_관리자만_쓴다(employee, method, path):
    team = root.get("/teams").json()[0]["id"]
    body = {"account_ids": [employee[1]], "role": "developer", "team_ids": [team]}
    changed = root.put("/accounts/roles", json=body)
    assert changed.status_code == 200, changed.text
    password = root.post(f"/accounts/{employee[1]}/reset-password").json()["password"]
    client = TestClient(app, base_url="https://testserver")
    body = {"login_id": employee[0], "password": password, "app": "console"}
    assert client.post("/auth/login", json=body).status_code == 200
    assert COOKIES["console"] in client.cookies
    assert client.request(method, path, json={}).status_code == 403


def test_최근_7일에_막은_요청을_센다(employee):
    before = root.get("/security").json()["week"]
    block(employee, 2)
    block(employee, 1, days_ago=8)
    after = root.get("/security").json()["week"]
    assert after == before | {"blocked": before["blocked"] + 2}


def test_MCP에서_막힌_것도_처리할_일로_센다(employee):
    before = root.get("/security").json()["week"]
    block(employee, 2)
    block_mcp(employee, "privacy_check_unavailable")
    assert tasks(employee[0]) == []
    block_mcp(employee, "output_personal_info_blocked")
    (task,) = tasks(employee[0])
    assert task["count"] == 3
    assert task["hits"][0]["task_name"] == "MCP github · get_issue 결과"
    after = root.get("/security").json()["week"]
    assert after["blocked"] == before["blocked"] + 2
    assert after["mcp_blocked"] == before["mcp_blocked"] + 1


def test_보안_관리자는_전체_관리자의_계정을_중지할_수_없다(employee):
    no, number, team, key = employee
    keeper, token = f"test-{uuid.uuid4().hex[:12]}", uuid.uuid4().hex
    with connect() as conn:
        conn.execute(
            "WITH made AS (INSERT INTO login_accounts (employee_no, name)"
            "   VALUES (%s, '보안') RETURNING id),"
            " given AS (INSERT INTO console_roles (account_id, role)"
            "   SELECT id, 'security_admin' FROM made)"
            " INSERT INTO login_sessions (token_hash, account_id, app, expires_at)"
            " SELECT %s, id, 'console', now() + interval '1 hour' FROM made",
            (keeper, token_hash(token)),
        )
        conn.execute(
            "UPDATE login_accounts SET role = 'admin' WHERE id = %s", (number,)
        )
    browser = TestClient(app, cookies={COOKIES["console"]: token})
    block(employee, 3)
    [task] = tasks(no)
    assert browser.get("/keys").status_code == 200  # 키는 보기만 한다
    assert browser.post(f"/teams/{team}/keys/{key}/revoke").status_code == 403
    switch = browser.patch(
        f"/teams/{team}/keys/{key}/enabled", json={"is_enabled": False}
    )
    assert switch.status_code == 403
    body = {
        "task_id": task["id"],
        "seen_until": task["at"],
        "result": "계정 중지",
        "reason": "반복 입력",
    }
    try:
        assert browser.post("/security/reviews", json=body).status_code == 403
        assert len(tasks(no)) == 1  # 판단도 남지 않는다
        with connect() as conn:
            conn.execute(
                "UPDATE login_accounts SET role = 'employee' WHERE id = %s", (number,)
            )
        assert browser.post("/security/reviews", json=body).status_code == 201
        assert tasks(no) == []
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM login_accounts WHERE employee_no = %s", (keeper,))


def test_확인할_키를_까닭과_함께_보여_준다(employee):
    _, account, team, old = employee
    with connect() as conn:

        def key(name, **values):
            row = {"created": "now()", "expires": "now() + '60 days'"} | values
            return conn.execute(
                "INSERT INTO api_keys (team_id, name, key_prefix, key_hash, account_id,"
                " created_at, expires_at, replaced_at, revoked_at, disabled_at)"
                " VALUES (%s, %s, 'secret-start', sha256(%s), %s,"
                f" {row['created']}, {row['expires']}, {row.get('replaced', 'NULL')},"
                f" {row.get('revoked', 'NULL')}, {row.get('disabled', 'NULL')})"
                " RETURNING id",
                (team, name, uuid.uuid4().bytes, row.get("account")),
            ).fetchone()[0]

        before = "now() - interval '40 days'"
        keys = {
            "정상": key("정상"),
            "직원": key("직원", account=account),
            "곧": key("곧", expires="now() + interval '2 days'"),
            "만료": key("만료", expires="now() - interval '2 days'"),
            "오래전 만료": key("오래전 만료", created=before, expires=before),
            "교체": key("교체", expires="now() + interval '1 day'", replaced="now()"),
            "폐기": key("폐기", created=before, revoked="now()"),
            "꺼짐": key("꺼짐", created=before, disabled="now()"),
            "안 씀": key("안 씀", created=before),
            "씀": key("씀", created=before),
        }
    block((employee[0], account, team, keys["씀"]), 1)
    try:
        working = root.get("/security").json()["keys"]["working"]
        ended = root.patch(f"/accounts/{account}", json={"is_active": False})
        assert ended.status_code == 200, ended.text
        found = root.get("/security").json()["keys"]
        assert found["working"] == working - 1, "막힌 키는 쓸 수 있는 키가 아니다"
        mine = {k["id"]: k for k in found["to_check"] if k["team"] == employee[0]}
        assert {k: v["problems"] for k, v in mine.items()} == {
            old: ["만료일 없음"],
            keys["직원"]: ["중지된 직원"],
            keys["곧"]: ["곧 만료"],
            keys["만료"]: ["만료됨"],
            keys["안 씀"]: ["미사용"],
        }
        assert mine[keys["직원"]]["employee"] == "홍길동"
        root.patch(
            f"/accounts/{account}",
            json={"is_active": False, "suspended_through": "2999-12-31"},
        )
        found = root.get("/security").json()["keys"]
        assert found["working"] == working - 1
        assert keys["직원"] not in {k["id"] for k in found["to_check"]}, "돌아올 사람"
        assert "secret-start" not in json.dumps(found), "키의 앞부분은 보내지 않는다"
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM request_logs WHERE team_id = %s", (team,))
            conn.execute("DELETE FROM api_keys WHERE id = ANY(%s)", ([*keys.values()],))


def test_키_수는_키_관리_화면과_같다(employee):
    found = root.get("/security").json()["keys"]
    statuses = [key["status"] for key in root.get("/keys").json()]
    assert found["working"] == statuses.count("사용 중") + statuses.count("교체됨")
    assert found["issued"] >= 1


def test_별칭이_부르는_모델의_회사만_키가_없다고_알린다():
    def missing():
        found = root.get("/security").json()["keys"]["companies"]
        return "gemini" in [c["provider"] for c in found if not c["updated_at"]]

    name = f"test-{uuid.uuid4().hex[:12]}"
    with connect() as conn:
        if conn.execute(
            "SELECT 1 FROM provider_keys WHERE provider = 'gemini'"
        ).fetchone():
            pytest.skip("gemini 키가 이미 있음")
        (model,) = conn.execute(
            "INSERT INTO models (provider, name, input_price, cached_price,"
            " cache_write_price, output_price) VALUES ('gemini', %s, 1, 1, 1, 1)"
            " RETURNING id",
            (name,),
        ).fetchone()
    try:
        before = missing()
        with connect() as conn:
            conn.execute(
                "INSERT INTO model_aliases (alias, model_id) VALUES (%s, %s)",
                (name, model),
            )
        assert (before, missing()) == (False, True)
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM model_aliases WHERE alias = %s", (name,))
            conn.execute("DELETE FROM models WHERE id = %s", (model,))
