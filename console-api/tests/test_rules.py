"""라우팅 규칙 API 시험. console-api 폴더에서 python -m pytest로 돌린다."""

import pytest
from fastapi.testclient import TestClient

from app import models_api, rules_api
from app.main import app
from app.model_store import ModelStore
from app.prism_default import add_prism_models
from app.providers import PROVIDERS

client = TestClient(app)
WORK = 4  # 번역


@pytest.fixture(autouse=True)
def empty_store(monkeypatch):
    """시험마다 빈 저장소에서 시작한다. 모델과 규칙은 같은 저장소를 쓴다."""
    new = ModelStore()
    monkeypatch.setattr(models_api, "store", new)
    monkeypatch.setattr(rules_api, "store", new)


def add(name, tier, **patch):
    body = {"provider_id": "openai", "name": name, "display_name": name, "tier": tier}
    model_id = client.post("/api/models", json=body).json()["id"]
    assert change(model_id, **({"is_enabled": True} | patch)).status_code == 200
    return model_id


def change(model_id, **patch):
    return client.patch(f"/api/models/{model_id}", json=patch)


def put(work_type_id, tier, model_id):
    return client.put(f"/api/rules/{work_type_id}/{tier}", json={"model_id": model_id})


def table():
    rules = client.get("/api/rules").json()
    return {(r["work_type_id"], r["tier"]): (r["model"] and r["model"]["id"], r["source"]) for r in rules}


def test_모델이_없으면_38칸이_비어_있다():
    assert len(table()) == 38
    assert set(table().values()) == {(None, "default_model")}


def test_프리즘_디폴트는_등급으로_모델을_고른다():
    basic = add("basic", "basic", is_default=True)
    assert table()[WORK, "premium"] == (basic, "default_model")  # 프리미엄 모델이 아직 없다
    premium = add("premium", "premium")
    assert table()[WORK, "basic"] == (basic, "prism")
    assert table()[WORK, "premium"] == (premium, "prism")


def test_같은_등급이_여럿이면_기본_모델_다음은_먼저_등록한_모델이다():
    first = add("first", "basic")
    second = add("second", "basic")
    assert table()[WORK, "basic"] == (first, "prism")
    change(second, is_default=True)
    assert table()[WORK, "basic"] == (second, "prism")
    change(first, is_enabled=False)
    assert table()[WORK, "basic"] == (second, "prism")


def test_회사가_정한_칸만_바뀌고_되돌릴_수_있다():
    basic = add("basic", "basic", is_default=True)
    premium = add("premium", "premium")
    before = table()

    changed = put(WORK, "basic", premium)
    assert changed.status_code == 200
    assert (changed.json()["field"], changed.json()["work_type"]) == ("문서", "번역")
    assert table() == before | {(WORK, "basic"): (premium, "custom")}

    put(WORK, "basic", basic)  # 정한 칸을 다시 바꾼다
    assert table()[WORK, "basic"] == (basic, "custom")

    for _ in range(2):  # 이미 되돌린 칸을 또 되돌려도 괜찮다
        assert client.delete(f"/api/rules/{WORK}/basic").status_code == 200
        assert table() == before


def test_잘못된_규칙은_거절한다():
    on = add("on", "basic")
    off = add("off", "basic", is_enabled=False)
    before = table()
    assert put(WORK, "basic", off).status_code == 409
    assert put(WORK, "basic", 99).status_code == 404
    assert put(20, "basic", on).status_code == 404
    assert put(WORK, "아주 어려움", on).status_code == 422
    assert client.delete("/api/rules/20/basic").status_code == 404
    assert table() == before


def test_회사_규칙이_쓰는_모델은_끌_수_없고_되돌리면_끌_수_있다():
    add("basic", "basic", is_default=True)
    premium = add("premium", "premium")
    put(WORK, "basic", premium)
    put(WORK, "premium", premium)
    refused = change(premium, is_enabled=False)
    assert refused.status_code == 409
    assert refused.json()["detail"].endswith("쓰는 업무: 번역")

    client.delete(f"/api/rules/{WORK}/basic")
    client.delete(f"/api/rules/{WORK}/premium")
    assert change(premium, is_enabled=False).status_code == 200


def test_프리즘_디폴트_모델이_등급별로_쓰이고_예비는_다른_회사다():
    add_prism_models(rules_api.store)
    models = {m["id"]: m for m in client.get("/api/models").json()}
    used = {d: models[table()[WORK, d][0]] for d in ("basic", "premium")}
    pairs = {d: (m["name"], models[m["backup_model_id"]]["name"]) for d, m in used.items()}
    assert pairs == {
        "basic": ("claude-haiku-5-5", "gpt-6-luna"),
        "premium": ("claude-opus-5-6", "gemini-4-carbon"),
    }
    # 업무가 달라도 등급이 같으면 같은 모델을 쓴다.
    assert all(rule == table()[WORK, tier] for (_, tier), rule in table().items())
    assert {source for _, source in table().values()} == {"prism"}
    assert [m["name"] for m in models.values() if m["is_default"]] == ["claude-haiku-5-5"]
    for m in models.values():
        assert m["provider_id"] in PROVIDERS and m["is_enabled"]
    for m in used.values():
        assert models[m["backup_model_id"]]["provider_id"] != m["provider_id"]
