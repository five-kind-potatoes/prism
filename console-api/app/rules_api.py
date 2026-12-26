"""라우팅 규칙 API. 업무와 등급마다 쓸 모델을 보고 바꾼다."""

from typing import Literal, get_args

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict

from app.model_store import Tier, store
from app.models_api import ModelOut
from app.routing import pick
from app.work_types import WORK_TYPES

router = APIRouter(prefix="/api/rules", tags=["라우팅 규칙"])


class RuleUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", json_schema_extra={"example": {"model_id": 1}})

    model_id: int


class RuleOut(BaseModel):
    work_type_id: int
    field: str
    work_type: str
    tier: Tier
    # custom: 회사가 정함, prism: 프리즘 디폴트, default_model: 맞는 등급이 없어 기본 모델을 씀
    source: Literal["custom", "prism", "default_model"]
    model: ModelOut | None  # 켜진 모델이 없으면 null


def to_rule(work_type_id: int, tier: Tier) -> dict:
    field, name = WORK_TYPES[work_type_id]
    custom_id = store.rules.get((work_type_id, tier))
    custom = None if custom_id is None else store.get(custom_id)
    model, source = pick(store.all(), custom, tier)
    return {
        "work_type_id": work_type_id,
        "field": field,
        "work_type": name,
        "tier": tier,
        "source": source,
        "model": model,
    }


def check_work_type(work_type_id: int) -> None:
    if work_type_id not in WORK_TYPES:
        raise HTTPException(404, "목록에 없는 업무입니다")


@router.get("", summary="라우팅 규칙표 보기", response_model=list[RuleOut])
def list_rules():
    """업무 19개와 등급 2개를 곱한 38칸을 모두 돌려준다. 회사가 정하지 않은 칸은 프리즘 디폴트로 채운다."""
    with store.lock:
        return [to_rule(id, tier) for id in WORK_TYPES for tier in get_args(Tier)]


@router.put("/{work_type_id}/{tier}", summary="한 칸의 모델을 회사가 정하기", response_model=RuleOut)
def set_rule(work_type_id: int, tier: Tier, body: RuleUpdate):
    """이미 정한 칸에 다시 보내면 새 모델로 바뀐다."""
    check_work_type(work_type_id)
    with store.lock:
        model = store.get(body.model_id)
        if model is None:
            raise HTTPException(404, "없는 모델입니다")
        if not model.is_enabled:
            raise HTTPException(409, "꺼진 모델은 고를 수 없습니다. 모델을 먼저 켜세요")
        store.rules[(work_type_id, tier)] = model.id
        return to_rule(work_type_id, tier)


@router.delete("/{work_type_id}/{tier}", summary="한 칸을 프리즘 디폴트로 되돌리기", response_model=RuleOut)
def reset_rule(work_type_id: int, tier: Tier):
    check_work_type(work_type_id)
    with store.lock:
        store.rules.pop((work_type_id, tier), None)
        return to_rule(work_type_id, tier)
