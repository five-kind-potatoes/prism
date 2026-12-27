"""실제 DB로 테스트한다. 테스트가 만든 팀과 키는 끝날 때 지운다."""

import hashlib
import os
import uuid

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
        conn.execute("DELETE FROM teams WHERE id = %s", (team["id"],))


@pytest.mark.parametrize("header", [None, "Bearer wrong", "Bearer 한글", "Basic abc"])
@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/teams"),
        ("POST", "/teams"),
        ("GET", "/teams/1/keys"),
        ("POST", "/teams/1/keys"),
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
