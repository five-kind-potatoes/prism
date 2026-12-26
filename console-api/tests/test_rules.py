"""라우팅 규칙 API 시험. console-api 폴더에서 python -m pytest로 돌린다."""

import pytest
from fastapi.testclient import TestClient

from app import models_api, rules_api
from app.main import app
from app.model_store import ModelStore
from app.prism_default import add_prism_models
from app.providers import PROVIDERS

client = TestClient(app)
DIFFICULTIES = ("easy", "normal", "hard", "hardest")
WORK = 4  # 번역
CODE = 5  # 코드 작성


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


def put(work_type_id, difficulty, model_id):
    return client.put(f"/api/rules/{work_type_id}/{difficulty}", json={"model_id": model_id})


def table():
    rules = client.get("/api/rules").json()
    return {(r["work_type_id"], r["difficulty"]): (r["model"] and r["model"]["id"], r["source"]) for r in rules}


def test_모델이_없으면_76칸이_비어_있다():
    assert len(table()) == 76
    assert set(table().values()) == {(None, "default_model")}


def test_프리즘_디폴트은_난이도로_등급을_고른다():
    basic = add("basic", "basic", is_default=True)
    assert table()[WORK, "hard"] == (basic, "default_model")  # 고성능 모델이 아직 없다
    high = add("high", "high")
    assert table()[WORK, "easy"] == table()[WORK, "normal"] == (basic, "prism")
    assert table()[WORK, "hard"] == (high, "prism")


def test_같은_등급이_여럿이면_기본_모델_다음은_먼저_등록한_모델이다():
    first = add("first", "basic")
    second = add("second", "basic")
    assert table()[WORK, "easy"] == (first, "prism")
    change(second, is_default=True)
    assert table()[WORK, "easy"] == (second, "prism")
    change(first, is_enabled=False)
    assert table()[WORK, "easy"] == (second, "prism")


def test_회사가_정한_칸만_바뀌고_되돌릴_수_있다():
    basic = add("basic", "basic", is_default=True)
    high = add("high", "high")
    before = table()

    changed = put(WORK, "easy", high)
    assert changed.status_code == 200
    assert (changed.json()["field"], changed.json()["work_type"]) == ("문서", "번역")
    assert table() == before | {(WORK, "easy"): (high, "custom")}

    put(WORK, "easy", basic)  # 정한 칸을 다시 바꾼다
    assert table()[WORK, "easy"] == (basic, "custom")

    for _ in range(2):  # 이미 되돌린 칸을 또 되돌려도 괜찮다
        assert client.delete(f"/api/rules/{WORK}/easy").status_code == 200
        assert table() == before


def test_잘못된_규칙은_거절한다():
    on = add("on", "basic")
    off = add("off", "basic", is_enabled=False)
    before = table()
    assert put(WORK, "easy", off).status_code == 409
    assert put(WORK, "easy", 99).status_code == 404
    assert put(20, "easy", on).status_code == 404
    assert put(WORK, "아주 어려움", on).status_code == 422
    assert client.delete("/api/rules/20/easy").status_code == 404
    assert table() == before


def test_회사_규칙이_쓰는_모델은_끌_수_없고_되돌리면_끌_수_있다():
    add("basic", "basic", is_default=True)
    high = add("high", "high")
    put(WORK, "easy", high)
    put(WORK, "hard", high)
    refused = change(high, is_enabled=False)
    assert refused.status_code == 409
    assert refused.json()["detail"].endswith("쓰는 업무: 번역")

    client.delete(f"/api/rules/{WORK}/easy")
    client.delete(f"/api/rules/{WORK}/hard")
    assert change(high, is_enabled=False).status_code == 200


def test_프리즘_디폴트_모델이_난이도별로_쓰이고_예비는_다른_회사다():
    add_prism_models(rules_api.store)
    models = {m["id"]: m for m in client.get("/api/models").json()}
    used = {d: models[table()[WORK, d][0]] for d in DIFFICULTIES}
    pairs = {d: (m["name"], models[m["backup_model_id"]]["name"]) for d, m in used.items()}
    assert pairs == {
        "easy": ("claude-haiku-5-5", "gpt-6-luna"),
        "normal": ("claude-haiku-5-5", "gpt-6-luna"),
        "hard": ("claude-sonnet-5-6", "gpt-6.2-sol"),
        "hardest": ("claude-opus-5-6", "gpt-6.3-astra"),
    }
    # 코딩 업무는 난이도와 상관없이 최고 성능 모델을 쓴다.
    assert {models[table()[CODE, d][0]]["name"] for d in DIFFICULTIES} == {"claude-opus-5-6"}
    assert {source for _, source in table().values()} == {"prism"}
    assert [m["name"] for m in models.values() if m["is_default"]] == ["claude-haiku-5-5"]
    for m in models.values():
        assert m["provider_id"] in PROVIDERS and m["is_enabled"]
    for m in used.values():
        assert models[m["backup_model_id"]]["provider_id"] != m["provider_id"]
