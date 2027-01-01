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


def test_비용_줄이기를_정하고_저장한_답변을_비운다(team):
    key = issue(team)
    [service] = services(team)
    assert (service["answer_reuse"], service["keep_turns"]) == ("off", None)
    path = f"/services/{service['id']}"
    body = {"answer_reuse": "similar", "answer_reuse_minutes": 360, "keep_turns": 20}
    changed = client.put(f"{path}/saving", json=body).json()
    assert changed == service | body

    def version():
        with connect() as conn:
            return conn.execute(
                "SELECT answer_reuse_version FROM services WHERE id = %s",
                (service["id"],),
            ).fetchone()[0]

    before = version()
    assert client.post(f"{path}/saved-answers/clear").json() == changed
    assert version() == before + 1

    # 다시 쓴 답변의 건수와 아낀 금액을 이번 달 것만 센다
    add_log(team, key, None, 0)
    add_log(team, key, None, 0, days_ago=40)
    with connect() as conn:
        conn.execute(
            "UPDATE request_logs SET answer_reuse = 'same', saved_usd = 0.5"
            " WHERE team_id = %s",
            (team["id"],),
        )
    [found] = services(team)
    assert (found["reused"], float(found["saved_usd"])) == (1, 0.5)
    [log] = [
        log for log in client.get(f"/requests?team_id={team['id']}&limit=1").json()
    ]
    assert (log["answer_reuse"], float(log["saved_usd"])) == ("same", 0.5)
    assert client.get("/requests/search?kind=저장한 답변").json()["total"] >= 2


@pytest.mark.parametrize(
    "body",
    [
        {"answer_reuse": "all"},
        {"answer_reuse": "same", "answer_reuse_minutes": 5},
        {"answer_reuse": "same", "answer_reuse_minutes": 2000},
        {"answer_reuse": "off", "keep_turns": 1},
        {},
    ],
)
def test_비용_줄이기의_잘못된_값을_거부한다(team, body):
    issue(team)
    [service] = services(team)
    assert client.put(f"/services/{service['id']}/saving", json=body).status_code == 422


def test_직원용_키와_없는_서비스는_답변을_다시_쓸_수_없다(team):
    with connect() as conn:
        service = conn.execute(
            "INSERT INTO services (team_id, name) VALUES (%s, '직원용 키') RETURNING id",
            (team["id"],),
        ).fetchone()[0]
    path = f"/services/{service}/saving"
    assert client.put(path, json={"answer_reuse": "same"}).status_code == 422
    assert client.put(path, json={"answer_reuse": "off", "keep_turns": 10}).is_success
    gone = f"/services/{2**63 - 1}"
    assert client.put(f"{gone}/saving", json={"answer_reuse": "off"}).status_code == 404
    assert client.post(f"{gone}/saved-answers/clear").status_code == 404


def test_갑자기_늘어난_사용량을_보여준다(team):
    with connect() as conn:
        conn.execute(
            "INSERT INTO usage_alerts VALUES (%s, '2026-12-31', 12, 3, '챗봇', 10)",
            (team["id"],),
        )
    found = [a for a in client.get("/usage-alerts").json() if a["team"] == team["name"]]
    assert [(float(a["used_usd"]), a["top_service"]) for a in found] == [(12, "챗봇")]
