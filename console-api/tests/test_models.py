"""실제 DB로 테스트한다. 테스트가 만든 별칭은 끝날 때 지운다."""

import os
import uuid

import pytest
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)
FAKE = {"provider": "fake", "model": "fake-model"}
CLAUDE = {"provider": "fake-claude", "model": "fake-claude-model"}


@pytest.fixture
def alias():
    name = f"test-{uuid.uuid4()}"
    yield name
    with connect() as conn:
        conn.execute("DELETE FROM model_aliases WHERE alias = %s", (name,))


def find(alias):
    return [a for a in client.get("/aliases").json() if a["alias"] == alias]


@pytest.mark.parametrize(
    ("method", "path"),
    [("GET", "/models"), ("GET", "/aliases"), ("PUT", "/aliases/a")],
)
def test_관리자_토큰이_없으면_거부한다(method, path):
    assert TestClient(app).request(method, path, json=FAKE).status_code == 401


def test_모델_목록에_요금이_보인다():
    haiku = [
        m for m in client.get("/models").json() if m["model"] == "claude-haiku-5-5"
    ]
    assert haiku[0]["provider"] == "anthropic"
    assert float(haiku[0]["output_price"]) == 0.5


def test_별칭을_만들고_다른_모델로_옮긴다(alias):
    created = client.put(f"/aliases/{alias}", json=FAKE)
    assert created.status_code == 200
    assert find(alias) == [created.json()]

    moved = client.put(f"/aliases/{alias}", json=CLAUDE).json()
    assert find(alias) == [moved]
    assert moved["model"] == "fake-claude-model"
    assert moved["updated_at"] > created.json()["updated_at"]


def test_없는_모델로는_옮길_수_없고_기존_연결이_유지된다(alias):
    client.put(f"/aliases/{alias}", json=FAKE)
    wrong = {"provider": "fake", "model": "no-such-model"}
    assert client.put(f"/aliases/{alias}", json=wrong).status_code == 404
    assert find(alias)[0]["model"] == "fake-model"


@pytest.mark.parametrize("name", ["한글", "a b", "a" * 101])
def test_잘못된_별칭은_거부한다(name):
    assert client.put(f"/aliases/{name}", json=FAKE).status_code == 422
