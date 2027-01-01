"""개발 도구 로그인을 실제 DB로 테스트한다. 만든 것은 끝날 때 지운다."""

import base64
import hashlib
import os
import secrets
import uuid

import pytest
from fastapi.testclient import TestClient

from app.auth import COOKIES, token_hash
from app.db import connect
from app.main import app

root = TestClient(app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"})
program = TestClient(app)  # 연결 프로그램. 쿠키도 관리자 토큰도 없다


@pytest.fixture
def team():
    """개발 도구 로그인을 켠 팀. 이 팀에 이어진 것까지 모두 지운다."""
    row = root.post("/teams", json={"name": f"test-{uuid.uuid4()}"}).json()
    other = root.post("/teams", json={"name": f"test-{uuid.uuid4()}"}).json()
    root.put(f"/teams/{row['id']}/tool-login", json={"is_on": True})
    yield row["id"], other["id"]
    ids = [row["id"], other["id"]]
    with connect() as conn:
        conn.execute("DELETE FROM api_keys WHERE team_id = ANY(%s)", (ids,))
        conn.execute("DELETE FROM services WHERE team_id = ANY(%s)", (ids,))
        conn.execute("DELETE FROM login_accounts WHERE team_id = ANY(%s)", (ids,))
        conn.execute("DELETE FROM teams WHERE id = ANY(%s)", (ids,))


@pytest.fixture
def person(team):
    """콘솔 역할이 없는 직원의 번호와, 그 직원이 로그인한 브라우저"""
    token = secrets.token_urlsafe(32)
    with connect() as conn:
        id_ = conn.execute(
            "INSERT INTO login_accounts (employee_no, name, team_id)"
            " VALUES (%s, '시험', %s) RETURNING id",
            (f"test-{uuid.uuid4()}", team[0]),
        ).fetchone()[0]
        conn.execute(
            "INSERT INTO login_sessions (token_hash, account_id, app, expires_at)"
            " VALUES (%s, %s, 'console', now() + interval '1 hour')",
            (token_hash(token), id_),
        )
    return id_, TestClient(app, cookies={COOKIES["console"]: token})


def approve(browser, **change):
    verifier = secrets.token_urlsafe(32)
    digest = hashlib.sha256(verifier.encode()).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
    body = {"challenge": challenge, "device_name": "시험 PC"} | change
    return verifier, browser.post("/auth/tools/approve", json=body)


def exchange(code, verifier):
    return program.post("/auth/tools/login", json={"code": code, "verifier": verifier})


def log_in(browser):
    verifier, response = approve(browser)
    assert response.status_code == 201, response.text
    done = exchange(response.json()["code"], verifier)
    assert done.status_code == 201, done.text
    assert done.headers["Cache-Control"] == "no-store"
    return done.json()["login_token"]


def get_token(login_token, tool="claude_code"):
    return program.post(
        "/auth/tools/token", json={"login_token": login_token, "tool": tool}
    )


def execute(query, *args):
    with connect() as conn:
        cur = conn.execute(query, args)
        return cur.fetchall() if cur.description else None


def test_역할이_없는_직원도_로그인하고_도구마다_토큰을_받는다(person, team):
    id_, browser = person
    me = browser.get("/auth/tools/me").json()
    assert (me["name"], me["is_allowed"]) == ("시험", True)
    login_token = log_in(browser)
    first, again = get_token(login_token).json(), get_token(login_token).json()
    codex = get_token(login_token, "codex").json()
    assert len({first["token"], again["token"], codex["token"], login_token}) == 4
    # Prism 키와 길이가 같아야 gateway가 질문에 섞인 토큰을 가린다
    assert all(len(t) == 49 for t in (login_token, first["token"]))
    rows = execute(
        "SELECT k.id, k.tool, s.name, k.team_id FROM tool_tokens t"
        " JOIN api_keys k ON k.id = t.api_key_id JOIN services s ON s.id = k.service_id"
        " WHERE k.account_id = %s",
        id_,
    )
    assert len(rows) == 3
    assert {row[1:] for row in rows} == {
        ("claude_code", "Claude Code", team[0]),
        ("codex", "Codex", team[0]),
    }
    assert len({row[0] for row in rows}) == 2  # 다시 받아도 줄이 늘지 않는다
    assert get_token(login_token, "other").status_code == 422


def test_역할이_없는_직원은_콘솔의_다른_것은_못_쓴다(person):
    _, browser = person
    assert browser.get("/auth/me?app=console").json()["permissions"] == {}
    for path in ("/teams", "/aliases", "/keys", "/usage", "/accounts"):
        assert browser.get(path).status_code == 401, path


def test_코드는_요청한_프로그램만_한_번_쓴다(person):
    _, browser = person
    verifier, response = approve(browser)
    code = response.json()["code"]
    # 코드를 가로채도 verifier를 모르면 못 쓰고, 그 코드는 버린다
    assert exchange(code, secrets.token_urlsafe(32)).status_code == 400
    assert exchange(code, verifier).status_code == 400
    verifier, response = approve(browser)
    code = response.json()["code"]
    assert exchange(code, verifier).status_code == 201
    assert exchange(code, verifier).status_code == 400
    verifier, response = approve(browser)
    execute("UPDATE tool_login_codes SET expires_at = now() - interval '1 second'")
    assert exchange(response.json()["code"], verifier).status_code == 400


def test_승인은_로그인한_직원이_콘솔_화면에서만_한다(person):
    _, browser = person
    assert approve(program)[1].status_code == 401
    assert program.get("/auth/tools/me").status_code == 401
    assert approve(browser, challenge="짧다")[1].status_code == 422
    browser.headers["Sec-Fetch-Site"] = "cross-site"
    assert approve(browser)[1].status_code == 403


def test_로그아웃하면_받아_둔_토큰도_지운다(person):
    _, browser = person
    mine, other = log_in(browser), log_in(browser)
    get_token(mine)
    hash_ = token_hash(get_token(other).json()["token"])
    for _ in range(2):  # 이미 끊었어도 같다
        response = program.post("/auth/tools/logout", json={"login_token": mine})
        assert response.status_code == 204
    assert get_token(mine).status_code == 401
    left = execute("SELECT token_hash FROM tool_tokens WHERE token_hash = %s", hash_)
    assert len(left) == 1  # 다른 PC는 그대로다
    assert get_token(other).status_code == 201


def test_팀을_끄거나_옮기면_막고_로그인이_끝나면_다시_로그인한다(person, team):
    id_, browser = person
    login_token = log_in(browser)
    path = f"/teams/{team[0]}/tool-login"
    assert root.put(path, json={"is_on": False}).json()["allows_tool_login"] is False
    assert get_token(login_token).status_code == 403
    assert approve(browser)[1].status_code == 403
    assert browser.get("/auth/tools/me").json()["is_allowed"] is False
    root.put(path, json={"is_on": True})
    assert get_token(login_token).status_code == 201
    execute("UPDATE login_accounts SET team_id = %s WHERE id = %s", team[1], id_)
    assert get_token(login_token).status_code == 403
    root.put(f"/teams/{team[1]}/tool-login", json={"is_on": True})
    assert get_token(login_token).status_code == 201
    teams = execute("SELECT team_id FROM api_keys WHERE account_id = %s", id_)
    assert {row[0] for row in teams} == set(team)
    execute("UPDATE tool_logins SET expires_at = now() + interval '1 minute'")
    ends = execute(
        "SELECT t.expires_at = l.expires_at FROM tool_tokens t"
        " JOIN tool_logins l ON l.id = t.login_id WHERE t.token_hash = %s",
        token_hash(get_token(login_token).json()["token"]),
    )
    assert ends == [(True,)]  # 토큰이 로그인보다 오래가지 않는다
    execute("UPDATE tool_logins SET expires_at = now() WHERE account_id = %s", id_)
    assert get_token(login_token).status_code == 401


def test_계정을_중지하면_연결이_끊긴다(person):
    id_, browser = person
    login_token = log_in(browser)
    verifier, response = approve(browser)
    # 다른 경로로 꺼져 로그인이 남아 있어도 토큰을 주지 않는다
    execute("UPDATE login_accounts SET is_active = false WHERE id = %s", id_)
    assert get_token(login_token).status_code == 403
    assert exchange(response.json()["code"], verifier).status_code == 401
    execute("UPDATE login_accounts SET is_active = true WHERE id = %s", id_)
    assert get_token(login_token).status_code == 201
    done = root.patch(f"/accounts/{id_}", json={"is_active": False})
    assert done.status_code == 200, done.text
    assert execute("SELECT 1 FROM tool_logins WHERE account_id = %s", id_) == []


def test_로그인용_줄은_키_화면에서_보이지도_바뀌지도_않는다(person, team):
    id_, browser = person
    login_token = log_in(browser)
    get_token(login_token)
    ((key_id,),) = execute("SELECT id FROM api_keys WHERE account_id = %s", id_)
    path = f"/teams/{team[0]}/keys"
    assert root.get(path).json() == []
    assert key_id not in {key["id"] for key in root.get("/keys").json()}
    assert root.post(f"{path}/{key_id}/revoke").status_code == 404
    assert root.post(f"{path}/{key_id}/rotate", json={}).status_code == 404
    # 같은 이름의 키를 발급해도 부딪히지 않는다
    assert root.post(path, json={"name": "Claude Code"}).status_code == 201
    assert get_token(login_token).status_code == 201


def test_내_PC만_보고_끊는다(person, team):
    _, browser = person
    login_token = log_in(browser)
    token = secrets.token_urlsafe(32)
    ((other,),) = execute(
        "INSERT INTO login_accounts (employee_no, name, team_id)"
        " VALUES (%s, '남', %s) RETURNING id",
        f"test-{uuid.uuid4()}",
        team[0],
    )
    execute(
        "INSERT INTO login_sessions (token_hash, account_id, app, expires_at)"
        " VALUES (%s, %s, 'console', now() + interval '1 hour')",
        token_hash(token),
        other,
    )
    stranger = TestClient(app, cookies={COOKIES["console"]: token})
    path = "/auth/tools/logins"
    assert program.get(path).status_code == 401
    assert stranger.get(path).json() == []
    [pc] = browser.get(path).json()
    assert pc["device_name"] == "시험 PC"

    assert stranger.delete(f"{path}/{pc['id']}").status_code == 204
    assert get_token(login_token).status_code == 201  # 남의 PC는 끊지 못한다
    cross = {"Sec-Fetch-Site": "cross-site"}
    assert browser.delete(f"{path}/{pc['id']}", headers=cross).status_code == 403
    assert browser.delete(f"{path}/{pc['id']}").status_code == 204
    assert browser.get(path).json() == []
    assert get_token(login_token).status_code == 401


def test_역할이_없어도_콘솔에서_사용량을_보고_한도를_신청한다(person, team):
    id_, browser = person
    get_token(log_in(browser), "codex")
    root.put(f"/teams/{team[0]}/employees/{id_}/limit", json={"monthly_limit_usd": 10})
    execute(
        "INSERT INTO request_logs (id, team_id, api_key_id, account_id, model_alias,"
        " status_code, is_streaming, cost_usd, budget_usd, latency_ms)"
        " SELECT gen_random_uuid(), team_id, id, account_id, 'a', 200, false, 2, 2, 1"
        " FROM api_keys WHERE account_id = %s",
        id_,
    )
    try:
        usage = browser.get("/auth/me/usage?app=console").json()
        assert (float(usage["used_usd"]), usage["used_percent"]) == (2, 20)
        [service] = usage["services"]
        assert (service["name"], float(service["used_usd"])) == ("Codex", 2)
        path = "/auth/me/budget-requests?app=console"
        path_steps = [{"account_id": id_, "kind": "결재"}]
        body = {
            "amount_usd": "5",
            "title": "시험",
            "reason": "시험",
            "path": path_steps,
        }
        assert browser.post(path, json=body).status_code == 201
        assert [row["status"] for row in browser.get(path).json()] == ["pending"]
    finally:
        execute("DELETE FROM budget_requests WHERE account_id = %s", id_)
        execute("DELETE FROM request_logs WHERE account_id = %s", id_)
