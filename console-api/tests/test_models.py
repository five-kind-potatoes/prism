"""모델 API 시험. console-api 폴더에서 python -m pytest로 돌린다."""

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import models_api
from app.main import app
from app.model_store import ModelStore
from app.providers import PROVIDERS

client = TestClient(app)


@pytest.fixture(autouse=True)
def empty_store(monkeypatch):
    """시험마다 빈 저장소에서 시작한다."""
    monkeypatch.setattr(models_api, "store", ModelStore())


def add(name, provider_id="openai", **patch):
    body = {"provider_id": provider_id, "name": name, "display_name": name.upper(), "tier": "basic"}
    response = client.post("/api/models", json=body)
    assert response.status_code == 201
    model_id = response.json()["id"]
    if patch:
        assert change(model_id, **patch).status_code == 200
    return model_id


def change(model_id, **patch):
    return client.patch(f"/api/models/{model_id}", json=patch)


def models():
    return {m["id"]: m for m in client.get("/api/models").json()}


def test_회사_목록이_게이트웨이와_같다():
    path = Path(__file__).parents[2] / "gateway-api/internal/provider/catalog.json"
    catalog = json.loads(path.read_text(encoding="utf-8"))
    assert PROVIDERS == {p["id"]: p["name"] for p in catalog}
    assert client.get("/api/providers").json() == [{"id": p["id"], "name": p["name"]} for p in catalog]


def test_등록하면_꺼진_채로_목록에_나온다():
    model_id = add("a")
    assert models() == {
        model_id: {
            "id": model_id, "provider_id": "openai", "name": "a", "display_name": "A", "tier": "basic",
            "is_enabled": False, "is_default": False, "backup_model_id": None,
        }
    }


def test_잘못된_등록은_거절한다():
    add("a")
    add("a", provider_id="groq")  # 회사가 다르면 이름이 같아도 된다
    good = {"provider_id": "openai", "name": "b", "display_name": "B", "tier": "basic"}
    for wrong, status in [
        ({"name": " a "}, 409),
        ({"provider_id": "없는회사"}, 404),
        ({"name": "  "}, 422),
        ({"tier": "최고"}, 422),
        ({"is_enabled": True}, 422),
    ]:
        assert client.post("/api/models", json=good | wrong).status_code == status, wrong
    assert len(models()) == 2


def test_켜고_끈다():
    model_id = add("a")
    assert change(model_id, is_enabled=True).json()["is_enabled"] is True
    assert models()[model_id]["is_enabled"] is True
    assert change(model_id, is_enabled=False).json()["is_enabled"] is False
    assert change(99, is_enabled=True).status_code == 404


def test_기본_모델은_끌_수_없고_바꾸면_끌_수_있다():
    a = add("a", is_enabled=True, is_default=True)
    b = add("b")
    assert change(a, is_enabled=False).status_code == 409
    assert change(a, is_default=False).status_code == 422
    assert change(b, is_default=True).status_code == 409  # 꺼진 모델
    assert models()[a]["is_default"] and models()[a]["is_enabled"]

    assert change(b, is_enabled=True, is_default=True).status_code == 200
    assert [m["id"] for m in models().values() if m["is_default"]] == [b]
    assert change(a, is_enabled=False).status_code == 200


def test_예비로_쓰이는_모델은_끌_수_없고_빼면_끌_수_있다():
    b = add("b")
    a = add("a", is_enabled=True)
    assert change(a, backup_model_id=b).status_code == 409  # 꺼진 모델
    assert change(a, backup_model_id=a).status_code == 409
    assert change(a, backup_model_id=99).status_code == 404
    change(b, is_enabled=True)
    assert change(a, backup_model_id=b).status_code == 200

    refused = change(b, is_enabled=False)
    assert refused.status_code == 409
    assert "A" in refused.json()["detail"]
    assert models()[b]["is_enabled"] is True

    assert change(a, backup_model_id=None).status_code == 200
    assert change(b, is_enabled=False).status_code == 200


def test_칸_이름이_틀리거나_값이_비면_거절한다():
    model_id = add("a", is_enabled=True)
    assert change(model_id, enabled=False).status_code == 422
    assert change(model_id, is_enabled=None).status_code == 422
    assert models()[model_id]["is_enabled"] is True
