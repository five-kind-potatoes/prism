"""직원이 본인 키를 직접 발급하는 일을 실제 DB로 테스트한다. 만든 것은 끝날 때 지운다."""

import hashlib
import os
import uuid

import pytest
from fastapi.testclient import TestClient

from app.auth import COOKIES, token_hash
from app.db import connect
from app.main import app
from app.own_keys import MAX_KEYS

root = TestClient(app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"})
MINE = "/auth/me/keys"


@pytest.fixture
def teams():
    """직접 발급을 켠 팀과 켜지 않은 팀"""
    with connect() as conn:
        ids = [
            conn.execute(
                "INSERT INTO teams (name, allows_own_keys) VALUES (%s, %s)"
                " RETURNING id",
                (f"test-{uuid.uuid4()}", is_on),
            ).fetchone()[0]
            for is_on in (True, False)
        ]
    yield ids
    with connect() as conn:
        for table in ("api_keys", "services", "login_accounts"):
            conn.execute(f"DELETE FROM {table} WHERE team_id = ANY(%s)", (ids,))
        conn.execute("DELETE FROM teams WHERE id = ANY(%s)", (ids,))


def hire(team, role=None):
    """직원을 만들고 (번호, 챗봇 브라우저, 콘솔 브라우저)를 돌려준다."""
    with connect() as conn:
        number = conn.execute(
            "INSERT INTO login_accounts (employee_no, name, team_id)"
            " VALUES (%s, '김직원', %s) RETURNING id",
            (f"test-ok-{uuid.uuid4()}", team),
        ).fetchone()[0]
        if role:
            conn.execute(
                "INSERT INTO console_roles (account_id, team_id, role)"
                " VALUES (%s, %s, %s)",
                (number, team, role),
            )
        browsers = []
        for to in ("chat", "console"):
            token = uuid.uuid4().hex
            conn.execute(
                "INSERT INTO login_sessions (token_hash, account_id, app, expires_at)"
                " VALUES (%s, %s, %s, now() + interval '1 hour')",
                (token_hash(token), number, to),
            )
            browsers.append(TestClient(app, cookies={COOKIES[to]: token}))
    return number, *browsers


def issue(chat, name="노트북", **more):
    return chat.post(f"{MINE}?app=chat", json={"name": name} | more)


def mine(chat):
    return chat.get(f"{MINE}?app=chat").json()


def saved(secret):
    """원문의 해시로 찾은 키의 (직원, 팀, 서비스, 막혔는지)"""
    with connect() as conn:
        return conn.execute(
            "SELECT k.account_id, k.team_id, s.name, k.revoked_at IS NOT NULL"
            " FROM api_keys k JOIN services s ON s.id = k.service_id"
            " WHERE key_hash = %s",
            (hashlib.sha256(secret.encode()).digest(),),
        ).fetchone()


def test_본인_키를_발급하고_원문은_한_번만_본다(teams):
    team, _ = teams
    number, chat, _ = hire(team)
    made = issue(chat)
    assert made.status_code == 201, made.text
    assert made.headers["Cache-Control"] == "no-store"
    secret = made.json()["key"]
    assert saved(secret) == (number, team, "직원용 키", False)
    found = mine(chat)
    assert found["can_issue"] is True
    assert [key["name"] for key in found["keys"]] == ["노트북"]
    assert secret not in str(found)
    # 관리자의 목록에도 주인과 함께 보인다
    [row] = [k for k in root.get("/keys").json() if k["team_id"] == team]
    assert (row["name"], row["employee"]) == ("노트북", "김직원")


def test_같은_이름은_본인_것끼리만_겹치지_않으면_된다(teams):
    team, _ = teams
    (_, one, _), (_, two, _) = hire(team), hire(team)
    assert issue(one).status_code == 201
    assert issue(one).status_code == 409
    assert issue(two).status_code == 201
    # 서비스의 키는 전처럼 팀 안에서 이름이 겹치지 않는다
    body = {"name": "챗봇"}
    assert root.post(f"/teams/{team}/keys", json=body).status_code == 201
    assert root.post(f"/teams/{team}/keys", json=body).status_code == 409


def test_켜지_않은_팀은_보고_폐기만_한다(teams):
    team, off = teams
    _, chat, _ = hire(off)
    assert mine(chat) == {"can_issue": False, "keys": []}
    assert issue(chat).status_code == 403
    # 켠 동안 발급한 키는 꺼도 남고, 교체는 못 해도 폐기는 할 수 있다
    _, chat, _ = hire(team)
    key = issue(chat).json()
    path = f"/teams/{team}/own-keys"
    assert root.put(path, json={"is_on": False}).json()["allows_own_keys"] is False
    assert len(mine(chat)["keys"]) == 1
    rotate = f"{MINE}/{key['id']}/rotate?app=chat"
    assert chat.post(rotate, json={}).status_code == 403
    assert chat.delete(f"{MINE}/{key['id']}?app=chat").status_code == 204
    assert mine(chat)["keys"] == []


def test_교체하면_이전_키도_하루_동안_동작한다(teams):
    number, chat, _ = hire(teams[0])
    old = issue(chat).json()
    path = f"{MINE}/{old['id']}/rotate?app=chat"
    new = chat.post(path, json={"expires_in_days": 30})
    assert new.status_code == 201, new.text
    assert saved(new.json()["key"])[0] == number
    states = {key["id"]: key["status"] for key in mine(chat)["keys"]}
    assert states == {old["id"]: "교체됨", new.json()["id"]: "사용 중"}
    assert chat.post(path, json={}).status_code == 409


def test_팀을_옮기고_교체하면_지금_팀의_키가_된다(teams):
    team, other = teams
    root.put(f"/teams/{other}/own-keys", json={"is_on": True})
    number, chat, _ = hire(team)
    old = issue(chat).json()
    root.patch(f"/accounts/{number}", json={"team_id": other})
    new = chat.post(f"{MINE}/{old['id']}/rotate?app=chat", json={}).json()
    assert saved(new["key"])[:2] == (number, other)


def test_다른_직원의_키는_다룰_수_없다(teams):
    team, _ = teams
    (_, one, _), (_, two, _) = hire(team), hire(team)
    key = issue(one).json()
    service = root.post(f"/teams/{team}/keys", json={"name": "챗봇"}).json()
    for found in (key, service):
        path = f"{MINE}/{found['id']}"
        assert two.delete(f"{path}?app=chat").status_code == 404
        assert two.post(f"{path}/rotate?app=chat", json={}).status_code == 404
    assert mine(two)["keys"] == []
    assert saved(key["key"])[3] is False


def test_키의_수와_기간을_제한한다(teams):
    _, chat, _ = hire(teams[0])
    assert issue(chat, expires_in_days=366).status_code == 422
    assert issue(chat, name=" ").status_code == 422
    assert issue(chat, account_id=1).status_code == 422
    keys = [issue(chat, f"키 {n}").json() for n in range(MAX_KEYS)]
    assert issue(chat, "하나 더").status_code == 409
    chat.delete(f"{MINE}/{keys[0]['id']}?app=chat")
    assert issue(chat, "하나 더").status_code == 201


def test_로그인하지_않았거나_다른_사이트면_거부한다(teams):
    _, chat, _ = hire(teams[0])
    assert TestClient(app).get(f"{MINE}?app=chat").status_code == 401
    path, other = f"{MINE}?app=chat", {"Sec-Fetch-Site": "cross-site"}
    assert chat.post(path, json={"name": "노트북"}, headers=other).status_code == 403


def test_키를_관리하는_사람이_맡은_팀만_켠다(teams):
    team, other = teams
    _, _, coder = hire(team, "developer")
    _, _, money = hire(team, "budget_manager")
    body = {"is_on": True}
    assert coder.put(f"/teams/{team}/own-keys", json=body).status_code == 200
    assert coder.put(f"/teams/{other}/own-keys", json=body).status_code == 403
    assert money.put(f"/teams/{team}/own-keys", json=body).status_code == 403
