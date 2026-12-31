"""콘솔의 Auto Router 화면. 질문 하나가 prism-auto에서 어느 쪽으로 가는지 라우터에 물어본다.

모델은 부르지 않고 질문도 남기지 않는다.
"""

import os

import httpx2
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.auth import require_admin

router = APIRouter(
    prefix="/router", dependencies=[Depends(require_admin)], tags=["Auto Router"]
)

# gateway-api와 같은 값이어야 시험 결과가 실제 요청과 같다
ROUTER_URL = os.environ.get("ROUTER_URL", "").rstrip("/")
USE_LEARNED = os.environ.get("ROUTER_USE_LEARNED", "").strip().lower() == "true"
# 라우터가 규칙만으로 고성능에 보내는 이유. 학습한 라우터의 판단보다 먼저다
RULES = {"tool_use", "complex_input", "empty_query"}


class Question(BaseModel):
    query: str = Field(min_length=1, max_length=20_000)


class Choice(BaseModel):
    alias: str
    reason: str


def choose(answer: dict, use_learned: bool) -> Choice:
    """gateway-api의 router.go와 같은 순서로 고른다."""
    learned = answer.get("learned_alias")
    if use_learned and learned and answer["reason"] not in RULES:
        return Choice(alias=learned, reason="learned_router")
    return Choice(alias=answer["alias"], reason=answer["reason"])


@router.post("/test", summary="질문이 어느 모델로 갈지 시험")
def test_route(question: Question) -> Choice:
    if not ROUTER_URL:
        raise HTTPException(503, "라우터 주소(ROUTER_URL) 설정 필요")
    try:
        response = httpx2.post(
            ROUTER_URL + "/route",
            json={
                "query": question.query,
                "features": {"char_len": len(question.query)},
            },
            timeout=3,
        )
        response.raise_for_status()
        return choose(response.json(), USE_LEARNED)
    except (httpx2.HTTPError, httpx2.InvalidURL, ValueError, KeyError) as error:
        raise HTTPException(503, "라우터 연결 실패. 잠시 후 다시 시도") from error
