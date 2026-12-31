"""실제 DB로 테스트한다. 바꾼 라우터 설정은 끝날 때 되돌린다."""

import os

import pytest
from fastapi.testclient import TestClient

from app.auto_router import choose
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
