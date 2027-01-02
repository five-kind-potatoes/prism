"""실제 DB로 테스트한다. 테스트가 만든 팀과 키는 끝날 때 지운다."""

import hashlib
import os
import uuid
from datetime import UTC, datetime

import psycopg
import pytest
from fastapi.testclient import TestClient

from app import teams
from app.db import connect
from app.main import app

ADMIN = {"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
client = TestClient(app, headers=ADMIN)


@pytest.fixture
def team():
    response = client.post("/teams", json={"name": f"test-{uuid.uuid4()}"})
    assert response.status_code == 201
    team = response.json()
    yield team
    with connect() as conn:
        conn.execute("DELETE FROM api_keys WHERE team_id = %s", (team["id"],))
        conn.execute("DELETE FROM services WHERE team_id = %s", (team["id"],))
        conn.execute("DELETE FROM teams WHERE id = %s", (team["id"],))


@pytest.mark.parametrize("header", [None, "Bearer wrong", "Bearer 한글", "Basic abc"])
@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/teams"),
        ("GET", "/keys"),
        ("POST", "/teams"),
        ("GET", "/teams/1/keys"),
        ("POST", "/teams/1/keys"),
        ("POST", "/teams/1/keys/1/revoke"),
        ("POST", "/teams/1/keys/1/rotate"),
        ("PATCH", "/teams/1/keys/1/enabled"),
    ],
)
def test_관리자_토큰이_없으면_거부한다(method, path, header):
    headers = {"Authorization": header.encode()} if header else {}
    response = TestClient(app).request(method, path, headers=headers)
    assert response.status_code == 401


def test_팀을_등록하면_목록에_보인다(team):
    assert team in client.get("/teams").json()


def test_같은_이름의_팀은_등록할_수_없다(team):
    assert client.post("/teams", json={"name": team["name"]}).status_code == 409


@pytest.mark.parametrize("name", ["", "   ", "a" * 101, "a\x00b"])
def test_잘못된_이름은_거부한다(name):
    assert client.post("/teams", json={"name": name}).status_code == 422


def test_키_원문은_발급할_때만_보이고_DB에는_해시만_남는다(team):
    path = f"/teams/{team['id']}/keys"
    response = client.post(path, json={"name": "챗봇"})
    assert response.status_code == 201
    assert response.headers["Cache-Control"] == "no-store"
    issued = response.json()
    key = issued.pop("key")
    assert key.startswith(issued["key_prefix"])

    listed = client.get(path)
    assert listed.json() == [issued]
    assert key not in listed.text

    with connect() as conn:
        row = conn.execute(
            "SELECT key_hash, api_keys::text FROM api_keys WHERE id = %s",
            (issued["id"],),
        ).fetchone()
    assert row[0] == hashlib.sha256(key.encode()).digest()
    assert key not in row[1]


def test_키는_발급할_때마다_다르고_이름은_겹칠_수_없다(team):
    path = f"/teams/{team['id']}/keys"
    first = client.post(path, json={"name": "a"}).json()["key"]
    second = client.post(path, json={"name": "b"}).json()["key"]
    assert first != second
    assert client.post(path, json={"name": "a"}).status_code == 409


def test_없는_팀에는_키를_발급할_수_없다():
    path = f"/teams/{2**63 - 1}/keys"
    assert client.post(path, json={"name": "a"}).status_code == 404
    assert client.get(path).status_code == 404


def test_DB_장애면_503을_보낸다(monkeypatch):
    def fail():
        raise psycopg.OperationalError("연결 실패")

    monkeypatch.setattr(teams, "connect", fail)
    assert client.get("/teams").status_code == 503


def issue(team, **body):
    response = client.post(f"/teams/{team['id']}/keys", json={"name": "챗봇"} | body)
    assert response.status_code == 201, response.text
    return response.json()


def days_left(key):
    left = datetime.fromisoformat(key["expires_at"]) - datetime.now(UTC)
    return left.total_seconds() / 86400


def statuses(team):
    return [k["status"] for k in client.get(f"/teams/{team['id']}/keys").json()]


def test_만료일을_정하지_않으면_90일이다(team):
    assert days_left(issue(team)) == pytest.approx(90, abs=0.1)
    assert days_left(issue(team, name="b", expires_in_days=7)) == pytest.approx(
        7, abs=0.1
    )


def test_쓸_수_있는_별칭을_정한다(team):
    assert issue(team)["allowed_aliases"] is None
    key = issue(team, name="b", allowed_aliases=["prism-fake", "prism-fake"])
    assert key["allowed_aliases"] == ["prism-fake"]
    for aliases in (["no-such-alias"], []):
        response = client.post(
            f"/teams/{team['id']}/keys", json={"name": "c", "allowed_aliases": aliases}
        )
        assert response.status_code == 422


def test_폐기하면_이름을_다시_쓸_수_있다(team):
    key = issue(team)
    path = f"/teams/{team['id']}/keys/{key['id']}"
    revoked = client.post(f"{path}/revoke")
    assert revoked.json()["status"] == "폐기됨"
    assert client.post(f"{path}/revoke").status_code == 200
    assert client.post(f"{path}/rotate", json={}).status_code == 409
    issue(team)
    assert statuses(team) == ["폐기됨", "사용 중"]


def test_교체하면_이전_키는_정한_시간_뒤에_만료된다(team):
    old = issue(team, allowed_aliases=["prism-fake"])
    path = f"/teams/{team['id']}/keys/{old['id']}/rotate"
    response = client.post(path, json={})
    assert response.status_code == 201
    assert response.headers["Cache-Control"] == "no-store"
    new = response.json()
    assert new["key"] != old["key"]
    assert (new["name"], new["allowed_aliases"]) == ("챗봇", ["prism-fake"])
    assert days_left(new) == pytest.approx(90, abs=0.1)

    listed = client.get(f"/teams/{team['id']}/keys").json()
    assert days_left(listed[0]) == pytest.approx(1, abs=0.1)
    assert statuses(team) == ["교체됨", "사용 중"]
    assert client.post(path, json={}).status_code == 409


def test_교체해도_이전_키의_만료일은_늘어나지_않는다(team):
    old = issue(team, expires_in_days=1)
    path = f"/teams/{team['id']}/keys/{old['id']}/rotate"
    assert client.post(path, json={"overlap_hours": 168}).status_code == 201
    listed = client.get(f"/teams/{team['id']}/keys").json()
    assert days_left(listed[0]) == pytest.approx(1, abs=0.1)


def switch(team, key, is_enabled):
    path = f"/teams/{team['id']}/keys/{key['id']}/enabled"
    return client.patch(path, json={"is_enabled": is_enabled})


def test_키를_끄고_다시_켠다(team):
    key = issue(team)
    for is_enabled, status in [(False, "꺼짐"), (False, "꺼짐"), (True, "사용 중")]:
        response = switch(team, key, is_enabled)
        assert (response.status_code, response.json()["status"]) == (200, status)
        listed = next(k for k in client.get("/keys").json() if k["id"] == key["id"])
        assert (listed["disabled_at"] is None) == is_enabled
    # 끈 키의 이름은 그대로 쓰는 중이다. 켰을 때 이름이 겹치면 안 된다
    switch(team, key, False)
    again = client.post(f"/teams/{team['id']}/keys", json={"name": key["name"]})
    assert again.status_code == 409
    assert switch(team, key, None).status_code == 422
    assert switch({"id": team["id"] + 1}, key, True).status_code == 404


def test_폐기하거나_만료된_키는_켤_수_없다(team):
    key = issue(team)
    switch(team, key, False)
    client.post(f"/teams/{team['id']}/keys/{key['id']}/revoke")
    assert switch(team, key, True).status_code == 409
    assert statuses(team) == ["폐기됨"]


def test_꺼_둔_키를_교체하면_이전_키는_바로_만료된다(team):
    key = issue(team)
    switch(team, key, False)
    path = f"/teams/{team['id']}/keys/{key['id']}/rotate"
    assert client.post(path, json={"overlap_hours": 168}).status_code == 201
    assert statuses(team) == ["만료됨", "사용 중"]
    assert switch(team, key, True).status_code == 409


def test_다른_팀의_키는_바꿀_수_없다(team):
    key = issue(team)
    for action in ("revoke", "rotate"):
        path = f"/teams/{team['id'] + 1}/keys/{key['id']}/{action}"
        assert client.post(path, json={}).status_code == 404
    assert statuses(team) == ["사용 중"]


def test_모든_팀의_키를_한_번에_본다(team):
    path = f"/teams/{team['id']}/keys"
    revoked = client.post(path, json={"name": "폐기할 키"}).json()
    client.post(f"{path}/{revoked['id']}/revoke")
    old = client.post(path, json={"name": "교체할 키"}).json()
    new = client.post(f"{path}/{old['id']}/rotate", json={}).json()

    response = client.get("/keys")
    keys = {k["id"]: k for k in response.json() if k["team_id"] == team["id"]}
    assert set(keys) == {revoked["id"], old["id"], new["id"]}
    assert {k["team"] for k in keys.values()} == {team["name"]}
    assert keys[revoked["id"]]["revoked_at"] is not None
    assert keys[old["id"]]["replaced_at"] is not None
    assert keys[new["id"]]["status"] == "사용 중"
    assert new["key"] not in response.text
