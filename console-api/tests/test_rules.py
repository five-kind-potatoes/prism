"""라우팅 규칙 API 시험. console-api 폴더에서 python -m pytest로 돌린다."""

import pytest
from fastapi.testclient import TestClient

from app import models_api, rules_api
from app.main import app
from app.model_store import ModelStore

client = TestClient(app)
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


def test_모델이_없으면_57칸이_비어_있다():
    assert len(table()) == 57
    assert set(table().values()) == {(None, "default_model")}


def test_프리즘_기본값은_난이도로_등급을_고른다():
    basic = add("basic", "basic", is_default=True)
    assert table()[CODE, "hard"] == (basic, "default_model")  # 고성능 모델이 아직 없다
    high = add("high", "high")
    assert table()[CODE, "easy"] == table()[CODE, "normal"] == (basic, "prism")
    assert table()[CODE, "hard"] == (high, "prism")


def test_같은_등급이_여럿이면_기본_모델_다음은_먼저_등록한_모델이다():
    first = add("first", "basic")
    second = add("second", "basic")
    assert table()[CODE, "easy"] == (first, "prism")
    change(second, is_default=True)
    assert table()[CODE, "easy"] == (second, "prism")
    change(first, is_enabled=False)
    assert table()[CODE, "easy"] == (second, "prism")


def test_회사가_정한_칸만_바뀌고_되돌릴_수_있다():
    basic = add("basic", "basic", is_default=True)
    high = add("high", "high")
    before = table()

    changed = put(CODE, "easy", high)
    assert changed.status_code == 200
    assert (changed.json()["field"], changed.json()["work_type"]) == ("개발", "코드 작성")
    assert table() == before | {(CODE, "easy"): (high, "custom")}

    put(CODE, "easy", basic)  # 정한 칸을 다시 바꾼다
    assert table()[CODE, "easy"] == (basic, "custom")

    for _ in range(2):  # 이미 되돌린 칸을 또 되돌려도 괜찮다
        assert client.delete(f"/api/rules/{CODE}/easy").status_code == 200
        assert table() == before


def test_잘못된_규칙은_거절한다():
    on = add("on", "basic")
    off = add("off", "basic", is_enabled=False)
    before = table()
    assert put(CODE, "easy", off).status_code == 409
    assert put(CODE, "easy", 99).status_code == 404
    assert put(20, "easy", on).status_code == 404
    assert put(CODE, "아주 어려움", on).status_code == 422
    assert client.delete("/api/rules/20/easy").status_code == 404
    assert table() == before


def test_회사_규칙이_쓰는_모델은_끌_수_없고_되돌리면_끌_수_있다():
    add("basic", "basic", is_default=True)
    high = add("high", "high")
    put(CODE, "easy", high)
    put(CODE, "hard", high)
    refused = change(high, is_enabled=False)
    assert refused.status_code == 409
    assert refused.json()["detail"].endswith("쓰는 업무: 코드 작성")

    client.delete(f"/api/rules/{CODE}/easy")
    client.delete(f"/api/rules/{CODE}/hard")
    assert change(high, is_enabled=False).status_code == 200
