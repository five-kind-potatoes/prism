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
def service():
    team = client.post("/teams", json={"name": f"test-{uuid.uuid4()}"}).json()
    key = client.post(f"/teams/{team['id']}/keys", json={"name": "챗봇"}).json()
    [found] = [s for s in cached() if s["team"] == team["name"]]
    yield found | {"team_id": team["id"], "key_id": key["id"]}
    with connect() as conn:
        for table in ("request_logs", "api_keys", "services"):
            conn.execute(f"DELETE FROM {table} WHERE team_id = %s", (team["id"],))
        conn.execute("DELETE FROM teams WHERE id = %s", (team["id"],))


def cached():
    return client.get("/cache/services").json()


def add_answer(service):
    with connect() as conn:
        conn.execute(
            "INSERT INTO answer_cache (service_id, team_id, scope, question,"
            " embedding, answer, alias, model_id, cost_usd)"
            " SELECT %s, %s, 'a', %s, array_fill(1, ARRAY[384])::vector,"
            " '답', 'prism-fake', min(id), 1 FROM models",
            (service["id"], service["team_id"], str(uuid.uuid4())),
        )


def add_log(service, saved):
    with connect() as conn:
        conn.execute(
            "INSERT INTO request_logs (id, team_id, api_key_id, model_alias,"
            " is_streaming, status_code, latency_ms, cache_saved_usd)"
            " VALUES (%s, %s, %s, 'a', false, 200, 1, %s)",
            (uuid.uuid4(), service["team_id"], service["key_id"], saved),
        )


def test_관리자_토큰이_없으면_거부한다():
    assert TestClient(app).get("/cache/services").status_code == 401


def test_처음에는_꺼져_있고_켤_수_있다(service):
    assert (service["is_on"], service["answers"], service["hits"]) == (False, 0, 0)
    path = f"/cache/services/{service['id']}"
    assert client.put(path, json={"is_on": True}).json()["is_on"]
    assert client.put(path, json={"on": True}).status_code == 422


def test_적중한_요청과_아낀_금액을_센다(service):
    for saved in (0.5, 0.25, None):
        add_log(service, saved)
    [found] = [s for s in cached() if s["id"] == service["id"]]
    assert (found["requests"], found["hits"], float(found["saved_usd"])) == (3, 2, 0.75)


def test_끄거나_비우면_저장한_답변을_지운다(service):
    path = f"/cache/services/{service['id']}"
    client.put(path, json={"is_on": True})
    add_answer(service)
    add_answer(service)
    assert client.put(path, json={"is_on": True}).json()["answers"] == 2
    emptied = client.delete(f"{path}/answers").json()
    assert (emptied["is_on"], emptied["answers"]) == (True, 0)
    add_answer(service)
    assert client.put(path, json={"is_on": False}).json()["answers"] == 0


def test_직원용_키와_없는_서비스는_켤_수_없다(service):
    with connect() as conn:
        conn.execute(
            "UPDATE services SET name = '직원용 키' WHERE id = %s", (service["id"],)
        )
    assert service["id"] not in [s["id"] for s in cached()]
    for service_id in (service["id"], 2**63 - 1):
        path = f"/cache/services/{service_id}"
        assert client.put(path, json={"is_on": True}).status_code == 404
