"""실제 DB로 테스트한다. 바꾼 라우터 설정은 끝날 때 되돌린다."""

import os
import uuid

import pytest
from fastapi.testclient import TestClient

from app.auto_router import choose, features_of
from app.db import connect
from app.main import app

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)
ANSWER = {
    "alias": "prism-smart",
    "learned_alias": "prism-fast",
    "learned_score": -0.05,
    "reason": "embedding_router",
}


@pytest.fixture
def settings():
    yield
    with connect() as conn:
        conn.execute("UPDATE router_settings SET is_on = true, fast_threshold = NULL")


def test_follows_learned_router_only_when_turned_on():
    assert choose(ANSWER, True, True, None).alias == "prism-fast"
    assert choose(ANSWER, False, True, None).alias == "prism-smart"


def test_settings_change_the_choice():
    assert choose(ANSWER, True, True, 0.0).alias == "prism-smart"
    assert choose(ANSWER, True, False, None).reason == "router_off"
    assert choose({**ANSWER, "reason": "tool_use"}, True, True, -1).reason == "tool_use"


def test_saves_and_returns_settings(settings):
    body = {"is_on": False, "level": 5}
    assert client.put("/router/settings", json=body).json() == body
    assert client.get("/router/settings").json() == body
    assert client.put("/router/settings", json={**body, "level": 9}).status_code == 422


def test_savings_answers():
    assert client.get("/router/savings").json()["requests"] >= 0


def test_reports_why_it_chose():
    answer = {**ANSWER, "learned_threshold": 0.6, "learned_factors": {"코드": 0.83}}
    found = choose(answer, True, True, None)
    assert (found.score, found.threshold, found.factors) == (-0.05, 0.6, {"코드": 0.83})
    assert choose(answer, True, True, 0.7).threshold == 0.7  # 콘솔에서 고른 기준


def test_counts_code_like_the_gateway():
    code = "이 코드 봐줘\n```python\n" + "x = 1\n" * 25 + "```"
    assert features_of(code)["code_lines"] == 25
    assert features_of("코드 없는 질문")["has_code_block"] is False


@pytest.fixture
def routed():
    """점수가 뚜렷한 요청, 애매한 요청, 규칙, 시간 초과, 기록이 생기기 전의 요청."""
    team = client.post("/teams", json={"name": f"test-{uuid.uuid4()}"}).json()["id"]
    key = client.post(f"/teams/{team}/keys", json={"name": "챗봇"}).json()["id"]
    word = f"업무-{uuid.uuid4()}"
    rows = {
        "clear": ("prism-fast", "learned_router", (0.9, 0.6)),
        "unsure": ("prism-smart", "learned_router", (0.58, 0.6)),
        "rule": ("prism-smart", "tool_use", (0.9, 0.6)),
        "failed": ("prism-smart", "router_timeout", (None, None)),
        "old": ("prism-fast", "learned_router", None),
    }
    ids = {name: str(uuid.uuid4()) for name in rows}
    with connect() as conn:
        for name, (alias, reason, score) in rows.items():
            conn.execute(
                "INSERT INTO request_logs (id, team_id, api_key_id, model_alias,"
                " is_streaming, status_code, latency_ms, requested_alias, route_reason,"
                " task_name)"
                " VALUES (%s, %s, %s, %s, false, 200, 10, 'prism-auto', %s, %s)",
                (ids[name], team, key, alias, reason, word),
            )
            if score:
                conn.execute(
                    "INSERT INTO route_logs (request_id, picked_alias, score, threshold,"
                    " factors, took_ms) VALUES (%s, %s, %s, %s, '{\"코드\": 0.83}', 12)",
                    (ids[name], alias, *score),
                )
    yield {"ids": ids, "word": word}
    with connect() as conn:
        for table in ("request_logs", "api_keys", "services"):
            conn.execute(f"DELETE FROM {table} WHERE team_id = %s", (team,))
        conn.execute("DELETE FROM teams WHERE id = %s", (team,))


def test_lists_route_logs(routed):
    def find(**query):
        query = {"query": routed["word"], **query}
        return client.get("/router/logs", params=query).json()

    page = find()
    names = {value: name for name, value in routed["ids"].items()}
    kinds = {names[log["id"]]: log["kind"] for log in page["logs"]}
    assert kinds == {
        "clear": "clear",
        "unsure": "unsure",
        "rule": "rule",
        "failed": "failed",
        "old": "clear",
    }
    assert page["total"] == 5
    assert page["counts"]["requests"] >= 5
    assert page["counts"]["failed"] >= 1

    [unsure] = find(kind="unsure")["logs"]
    assert (unsure["score"], unsure["threshold"]) == (0.58, 0.6)
    assert unsure["factors"] == {"코드": 0.83}
    assert find(alias="prism-fast")["total"] == 2
    by_score = [log["score"] for log in find(sort="score", is_down=False)["logs"]]
    assert by_score == [0.58, 0.9, 0.9, None, None]
    assert find(start="2000-01-01", end="2000-01-02")["total"] == 0

    place = page["logs"][0]["place"]
    assert {log["place"] for log in page["logs"]} == {place}
    assert find(place=place)["total"] == 5
    assert find(place=["없는 부서", place])["total"] == 5
    assert find(place="없는 부서")["total"] == 0
    assert find(query=place)["total"] == 5
    for sort in ("place", "person"):
        assert find(sort=sort)["total"] == 5
