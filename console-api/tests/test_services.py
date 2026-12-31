"""실제 DB로 테스트한다. 테스트가 만든 데이터는 끝날 때 지운다."""

import os
import uuid

import pytest
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)


@pytest.fixture
def team():
    team = client.post("/teams", json={"name": f"test-{uuid.uuid4()}"}).json()
    yield team
    with connect() as conn:
        for table in ("request_logs", "api_keys", "services"):
            conn.execute(f"DELETE FROM {table} WHERE team_id = %s", (team["id"],))
        conn.execute("DELETE FROM teams WHERE id = %s", (team["id"],))


def issue(team, name="챗봇"):
    response = client.post(f"/teams/{team['id']}/keys", json={"name": name})
    assert response.status_code == 201, response.text
    return response.json()


def services(team):
    return [s for s in client.get("/services").json() if s["team_id"] == team["id"]]


def add_log(team, key, budget, cost, days_ago=0):
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO request_logs (id, team_id, api_key_id, model_alias,
                is_streaming, status_code, latency_ms, budget_usd, cost_usd, created_at)
            VALUES (%s, %s, %s, 'a', false, 200, 1, %s, %s,
                now() - make_interval(days => %s))
            """,
            (uuid.uuid4(), team["id"], key["id"], budget, cost, days_ago),
        )


@pytest.mark.parametrize(
    ("method", "path"), [("GET", "/services"), ("PUT", "/teams/1/services/1/limit")]
)
def test_관리자_토큰이_없으면_거부한다(method, path):
    assert TestClient(app).request(method, path, json={}).status_code == 401


def test_키를_발급하면_서비스가_등록된다(team):
    issue(team)
    issue(team, "검색")
    found = services(team)
    assert {s["name"] for s in found} == {"챗봇", "검색"}
    assert {s["team"] for s in found} == {team["name"]}
    assert {s["monthly_limit_usd"] for s in found} == {None}


def test_키를_바꿔도_서비스와_사용액이_이어진다(team):
    old = issue(team)
    add_log(team, old, 1, 0.5)
    path = f"/teams/{team['id']}/keys"
    new = client.post(f"{path}/{old['id']}/rotate", json={}).json()
    add_log(team, new, 2, 2)
    client.post(f"{path}/{new['id']}/revoke")
    add_log(team, issue(team), 3, 3)
    add_log(team, new, 100, 100, days_ago=40)  # 지난달

    [service] = services(team)
    assert float(service["used_usd"]) == 6
    assert float(service["cost_usd"]) == 5.5
    assert service["requests"] == 3


def test_한도를_정하고_없앤다(team):
    add_log(team, issue(team), 2, 1)
    [service] = services(team)
    path = f"/teams/{team['id']}/services/{service['id']}/limit"

    changed = client.put(path, json={"monthly_limit_usd": 8}).json()
    assert (float(changed["monthly_limit_usd"]), changed["used_percent"]) == (8, 25)
    assert services(team) == [changed]
    zero = client.put(path, json={"monthly_limit_usd": 0}).json()
    assert (float(zero["monthly_limit_usd"]), zero["used_percent"]) == (0, None)
    assert client.put(path, json={"monthly_limit_usd": None}).json() == service


@pytest.mark.parametrize("body", [{}, {"monthly_limit_usd": -1}, {"limit": 1}])
def test_잘못된_한도는_거부한다(team, body):
    issue(team)
    path = f"/teams/{team['id']}/services/{services(team)[0]['id']}/limit"
    assert client.put(path, json=body).status_code == 422


def test_없거나_다른_팀의_서비스는_한도를_바꿀_수_없다(team):
    issue(team)
    [service] = services(team)
    # 팀 번호로 권한을 확인하므로, 다른 팀의 서비스를 끼워 넣을 수 없어야 한다
    for team_id, service_id in ((team["id"], 2**63 - 1), (2**63 - 1, service["id"])):
        path = f"/teams/{team_id}/services/{service_id}/limit"
        assert client.put(path, json={"monthly_limit_usd": 1}).status_code == 404
    assert services(team) == [service]
