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
    [
        ("GET", "/models"),
        ("POST", "/models"),
        ("PATCH", "/models/fake/a"),
        ("DELETE", "/models/fake/a"),
        ("GET", "/aliases"),
        ("PUT", "/aliases/a"),
    ],
)
def test_관리자_토큰이_없으면_거부한다(method, path):
    assert TestClient(app).request(method, path, json=FAKE).status_code == 401


def test_모델_목록에_요금이_보인다():
    haiku = [
        m for m in client.get("/models").json() if m["model"] == "claude-haiku-5-5"
    ]
    assert haiku[0]["provider"] == "anthropic"
    assert float(haiku[0]["output_price"]) == 0.5


PRICES = {
    "input_price": 1,
    "cached_price": 0.1,
    "cache_write_price": 1.25,
    "output_price": 2,
}


@pytest.fixture
def new_model():
    target = {"provider": "fake", "model": f"test/{uuid.uuid4()}"}
    yield target
    with connect() as conn:
        conn.execute("DELETE FROM models WHERE name = %s", (target["model"],))


def switch(target, on):
    path = f"/models/{target['provider']}/{target['model']}"
    return client.patch(path, json={"is_enabled": on})


def test_모델을_등록하고_켜야_별칭에_연결할_수_있다(new_model, alias):
    created = client.post("/models", json=new_model | PRICES)
    assert created.status_code == 201
    assert created.json()["is_enabled"] is False
    assert created.json() in client.get("/models").json()
    assert client.post("/models", json=new_model | PRICES).status_code == 409

    path = f"/aliases/{alias}"
    assert client.put(path, json=new_model).status_code == 404
    assert switch(new_model, True).json()["is_enabled"] is True
    assert client.put(path, json=new_model).status_code == 200
    refused = switch(new_model, False)
    assert refused.status_code == 409 and alias in refused.json()["detail"]

    # 대체 순서에서 쓰고 있어도 끌 수 없다
    client.put(path, json=FAKE)
    order = f"{path}/fallbacks"
    assert client.put(order, json={"models": [new_model]}).status_code == 200
    assert switch(new_model, False).status_code == 409
    client.put(order, json={"models": []})
    assert switch(new_model, False).status_code == 200
    assert client.put(order, json={"models": [new_model]}).status_code == 404


def test_사내_LLM은_요금_0으로_등록한다(new_model):
    prices = dict.fromkeys(PRICES, 0)
    created = client.post("/models", json=new_model | {"provider": "local"} | prices)
    assert created.status_code == 201
    assert created.json()["provider"] == "local"


def test_Gemini_모델을_등록할_수_있다(new_model):
    created = client.post("/models", json=new_model | {"provider": "gemini"} | PRICES)
    assert created.status_code == 201
    assert created.json()["provider"] == "gemini"


@pytest.mark.parametrize(
    "wrong",
    [
        *({name: None} for name in PRICES),
        {"input_price": -1},
        {"long_over": 0},
        {"provider": "unknown"},
        {"model": " "},
        {"is_enabled": True},
    ],
)
def test_단가가_없거나_잘못된_모델은_등록하지_않는다(new_model, wrong):
    body = {k: v for k, v in (new_model | PRICES | wrong).items() if v is not None}
    assert client.post("/models", json=body).status_code == 422


def test_없는_모델은_켤_수_없다():
    missing = {"provider": "fake", "model": "no-such-model"}
    assert switch(missing, True).status_code == 404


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


@pytest.mark.parametrize("name", ["prism-fast", "prism-smart"])
def test_Auto_Router가_쓰는_별칭은_지우지_않는다(name):
    assert client.delete(f"/aliases/{name}").status_code == 409


def test_별칭을_지우면_목록과_DB에서_없어진다(alias):
    assert client.put(f"/aliases/{alias}", json=FAKE).status_code == 200

    assert client.delete(f"/aliases/{alias}").status_code == 204

    assert find(alias) == []
    assert client.delete(f"/aliases/{alias}").status_code == 404


def test_모델을_지우면_목록과_DB에서_없어진다(alias):
    target = {"provider": "fake", "model": f"test-{uuid.uuid4()}"}
    prices = dict.fromkeys(
        ["input_price", "cached_price", "cache_write_price", "output_price"], 1
    )
    assert client.post("/models", json={**target, **prices}).status_code == 201
    path = f"/models/{target['provider']}/{target['model']}"
    assert client.patch(path, json={"is_enabled": True}).status_code == 200
    assert client.put(f"/aliases/{alias}", json=target).status_code == 200

    # 별칭이 쓰는 동안에는 지우지 않는다
    response = client.delete(path)
    assert response.status_code == 409
    assert alias in response.json()["detail"]

    assert client.delete(f"/aliases/{alias}").status_code == 204
    assert client.delete(path).status_code == 204
    assert target["model"] not in [m["model"] for m in client.get("/models").json()]
    assert client.delete(path).status_code == 404
