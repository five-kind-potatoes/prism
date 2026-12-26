"""모델 등록, 목록, 켜고 끄기 API."""

from dataclasses import replace
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, StringConstraints

from app.model_store import Model, store
from app.providers import PROVIDERS
from app.work_types import WORK_TYPES

router = APIRouter(prefix="/api", tags=["AI 모델"])

# 앞뒤 빈칸을 떼고 1~100자만 받는다.
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]


class ModelCreate(BaseModel):
    # 정해 둔 칸 말고 다른 칸이 오면 거절한다. 칸 이름을 잘못 써도 바로 알 수 있다.
    # 예시는 /docs 화면의 입력 칸에 미리 채워진다.
    model_config = ConfigDict(
        extra="forbid",
        json_schema_extra={
            "example": {
                "provider_id": "openai",
                "name": "gpt-6-luna",
                "display_name": "GPT-6 Luna",
                "tier": "basic",
            }
        },
    )

    provider_id: str
    name: Name
    display_name: Name
    tier: Literal["basic", "standard", "high", "top"]


class ModelUpdate(BaseModel):
    """바꿀 칸만 보낸다. 보내지 않은 칸은 그대로 둔다."""

    # 아래 = 뒤의 값은 "안 보내도 되는 칸"이라는 표시일 뿐이고 저장되지 않는다.
    model_config = ConfigDict(extra="forbid", json_schema_extra={"example": {"is_enabled": True}})

    is_enabled: bool = False
    # 기본 모델은 비워 둘 수 없어서 true만 받는다. 바꾸려면 새 모델에 true를 보낸다.
    is_default: Literal[True] = True
    backup_model_id: int | None = None  # null을 보내면 예비 모델을 뺀다


class ModelOut(BaseModel):
    id: int
    provider_id: str
    name: str
    display_name: str
    tier: str
    is_enabled: bool
    is_default: bool
    backup_model_id: int | None


class ProviderOut(BaseModel):
    id: str
    name: str


@router.get("/providers", summary="고를 수 있는 AI 회사 보기")
def list_providers() -> list[ProviderOut]:
    return [ProviderOut(id=id, name=name) for id, name in PROVIDERS.items()]


@router.get("/models", summary="모델 목록 보기", response_model=list[ModelOut])
def list_models():
    with store.lock:
        return store.all()


@router.post("/models", summary="모델 등록", status_code=201, response_model=ModelOut)
def create_model(body: ModelCreate):
    """등록한 모델은 꺼진 상태로 시작한다."""
    if body.provider_id not in PROVIDERS:
        raise HTTPException(404, "목록에 없는 AI 회사입니다")
    with store.lock:
        if any((m.provider_id, m.name) == (body.provider_id, body.name) for m in store.all()):
            raise HTTPException(409, "이미 등록한 모델입니다")
        return store.add(**body.model_dump())


@router.patch("/models/{model_id}", summary="모델 켜고 끄기, 기본·예비 모델 정하기", response_model=ModelOut)
def update_model(model_id: int, body: ModelUpdate):
    with store.lock:
        before = store.get(model_id)
        if before is None:
            raise HTTPException(404, "없는 모델입니다")
        # exclude_unset은 요청에 들어 있던 칸만 꺼낸다.
        after = replace(before, **body.model_dump(exclude_unset=True))
        check(after)
        store.save(after)
        return after


def check(model: Model) -> None:
    """바꾼 결과를 저장해도 되는지 본다. 안 되면 409로 거절한다."""
    if not model.is_enabled:
        if model.is_default:
            raise HTTPException(409, "기본 모델은 켜져 있어야 합니다. 끄려면 다른 모델을 기본으로 정하세요")
        users = [m.display_name for m in store.all() if m.backup_model_id == model.id]
        if users:
            raise HTTPException(409, f"예비 모델로 쓰이고 있어 끌 수 없습니다. 쓰는 모델: {', '.join(users)}")
        works = dict.fromkeys(WORK_TYPES[work_id][1] for (work_id, _), id in store.rules.items() if id == model.id)
        if works:
            raise HTTPException(409, f"라우팅 규칙이 쓰고 있어 끌 수 없습니다. 쓰는 업무: {', '.join(works)}")

    if model.backup_model_id is not None:
        if model.backup_model_id == model.id:
            raise HTTPException(409, "자기 자신은 예비 모델로 정할 수 없습니다")
        backup = store.get(model.backup_model_id)
        if backup is None:
            raise HTTPException(404, "예비로 정한 모델이 없습니다")
        if not backup.is_enabled:
            raise HTTPException(409, "꺼진 모델은 예비 모델로 정할 수 없습니다")
