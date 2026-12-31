import os
import uuid
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app

ADMIN = {"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
client = TestClient(app, headers=ADMIN)


@pytest.fixture
def request_log():
    team = client.post("/teams", json={"name": f"test-{uuid.uuid4()}"}).json()
    key = client.post(f"/teams/{team['id']}/keys", json={"name": "챗봇"}).json()
    request_id = str(uuid.uuid4())
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO request_logs (id, team_id, api_key_id, model_alias,
                is_streaming, status_code, latency_ms, cost_usd,
                user_id, personal_info, requested_alias, route_reason)
            VALUES (%s, %s, %s, 'prism-fast', false, 200, 10, 0.00001234,
                'emp-1', '{"전화번호": 2}', 'prism-auto', 'embedding_router')
            """,
            (request_id, team["id"], key["id"]),
        )
    yield {"id": request_id, "team": team}
    with connect() as conn:
        conn.execute("DELETE FROM request_logs WHERE team_id = %s", (team["id"],))
        conn.execute("DELETE FROM api_keys WHERE team_id = %s", (team["id"],))
        conn.execute("DELETE FROM services WHERE team_id = %s", (team["id"],))
        conn.execute("DELETE FROM teams WHERE id = %s", (team["id"],))


def test_요청_ID로_기록을_찾는다(request_log):
    found = client.get(f"/requests/{request_log['id']}").json()
    assert found["team"] == request_log["team"]["name"]
    assert found["service"] == "챗봇"
    assert found["cost_usd"] == "0.00001234"
    assert found["input_tokens"] is None
    assert found["user_id"] == "emp-1"
    assert found["model_alias"] == "prism-fast"
    assert found["requested_alias"] == "prism-auto"
    assert found["route_reason"] == "embedding_router"
    assert found["personal_info"] == {"전화번호": 2}


def test_팀별로_목록을_본다(request_log):
    team_id = request_log["team"]["id"]
    listed = client.get("/requests", params={"team_id": team_id}).json()
    assert [r["id"] for r in listed] == [request_log["id"]]
    assert client.get("/requests", params={"team_id": 2**63 - 1}).json() == []


def test_막은_요청과_가린_요청을_따로_본다(request_log):
    team_id = request_log["team"]["id"]

    def listed(**query):
        found = client.get("/requests", params={"team_id": team_id, **query})
        return [r["id"] for r in found.json()]

    assert listed(privacy="masked") == [request_log["id"]]
    assert listed(privacy="blocked") == []
    with connect() as conn:
        conn.execute(
            "UPDATE request_logs SET error_code = 'personal_info_blocked'"
            " WHERE id = %s",
            (request_log["id"],),
        )
    assert listed(privacy="masked") == []
    today = datetime.now(ZoneInfo("Asia/Seoul")).date()
    assert listed(privacy="blocked", start=today) == [request_log["id"]]
    assert listed(privacy="blocked", start=today + timedelta(days=1)) == []


def test_명단에_있는_직원은_이름을_보낸다(request_log):
    path = f"/requests/{request_log['id']}"
    assert client.get(path).json()["employee"] is None
    with connect() as conn:
        conn.execute(
            "INSERT INTO login_accounts (employee_no, name) VALUES ('emp-1', '김직원')"
        )
    try:
        assert client.get(path).json()["employee"] == "김직원"
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM login_accounts WHERE employee_no = 'emp-1'")


def test_없는_요청은_404를_보낸다():
    assert client.get(f"/requests/{uuid.uuid4()}").status_code == 404


def test_관리자만_볼_수_있다():
    assert TestClient(app).get("/requests").status_code == 401
    assert TestClient(app).get(f"/requests/{uuid.uuid4()}").status_code == 401
