"""콘솔의 Auto Router 화면. 설정, 질문 시험, 절감액.

설정은 gateway-api(router_settings.go)가 prism-auto 요청마다 읽는다.
"""

import os
from decimal import Decimal
from typing import Literal

import httpx2
from fastapi import APIRouter, Depends, HTTPException
from psycopg.rows import dict_row
from pydantic import BaseModel, Field

from app.auth import require_admin
from app.db import connect

router = APIRouter(
    prefix="/router", dependencies=[Depends(require_admin)], tags=["Auto Router"]
)

# gateway-api와 같은 값이어야 시험 결과가 실제 요청과 같다
ROUTER_URL = os.environ.get("ROUTER_URL", "").rstrip("/")
USE_LEARNED = os.environ.get("ROUTER_USE_LEARNED", "").strip().lower() == "true"
# 라우터가 규칙만으로 고성능에 보내는 이유. 학습한 라우터의 판단보다 먼저다
RULES = {"tool_use", "complex_input", "empty_query"}
# 저비용으로 보내는 정도. 괄호는 평가 자료 1,528건에서 저비용으로 간 대략의 비율이다
LEVELS: dict[int, float | None] = {
    1: 0.0046,  # 20%
    2: -0.027,  # 35%
    3: None,  # 50%. 라우터의 기본값(learned.json)
    4: -0.078,  # 65%
    5: -0.1065,  # 80%
}
Level = Literal[1, 2, 3, 4, 5]


class Settings(BaseModel):
    is_on: bool
    level: Level


class Question(BaseModel):
    query: str = Field(min_length=1, max_length=20_000)


class Choice(BaseModel):
    alias: str
    reason: str


class Savings(BaseModel):
    """최근 30일의 prism-auto 요청. 저장한 답변을 보낸 요청은 뺀다. 금액은 달러이고 JSON에서는 문자열이다."""

    requests: int
    fast_requests: int
    cost_usd: Decimal  # 실제로 든 비용
    saved_usd: Decimal  # 저비용 요청을 모두 prism-smart로 보냈다면 더 들었을 금액(추정)


def read_settings(cur) -> dict:
    cur.execute("SELECT is_on, fast_threshold FROM router_settings")
    return cur.fetchone()


def level_of(threshold: float | None) -> int:
    return next((level for level, value in LEVELS.items() if value == threshold), 3)


def choose(answer: dict, use_learned: bool, is_on: bool, threshold) -> Choice:
    """gateway-api의 router.go, router_settings.go와 같은 순서로 고른다."""
    learned = answer.get("learned_alias")
    if not is_on:
        return Choice(alias="prism-smart", reason="router_off")
    if not (use_learned and learned and answer["reason"] not in RULES):
        return Choice(alias=answer["alias"], reason=answer["reason"])
    if threshold is not None:
        is_fast = answer["learned_score"] >= threshold
        learned = "prism-fast" if is_fast else "prism-smart"
    return Choice(alias=learned, reason="learned_router")


@router.get("/settings", summary="Auto Router 설정 보기")
def get_settings() -> Settings:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        row = read_settings(cur)
    return Settings(is_on=row["is_on"], level=level_of(row["fast_threshold"]))


@router.put("/settings", summary="Auto Router 설정 바꾸기")
def set_settings(body: Settings) -> Settings:
    """다음 prism-auto 요청부터 적용된다."""
    with connect() as conn:
        conn.execute(
            "UPDATE router_settings"
            " SET is_on = %s, fast_threshold = %s, updated_at = now()",
            (body.is_on, LEVELS[body.level]),
        )
    return body


@router.get("/savings", summary="최근 30일 절감액")
def get_savings() -> Savings:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            WITH smart AS (
                SELECT m.input_price, m.output_price
                FROM model_aliases a JOIN models m ON m.id = a.model_id
                WHERE a.alias = 'prism-smart'
            )
            SELECT count(*) AS requests,
                   count(*) FILTER (WHERE r.model_alias = 'prism-fast')
                       AS fast_requests,
                   COALESCE(sum(r.cost_usd), 0) AS cost_usd,
                   COALESCE(round(sum(
                       (r.input_tokens * s.input_price
                        + r.output_tokens * s.output_price) / 1000000 - r.cost_usd
                   ) FILTER (WHERE r.model_alias = 'prism-fast'), 8), 0) AS saved_usd
            FROM request_logs r LEFT JOIN smart s ON true
            WHERE r.requested_alias = 'prism-auto' AND r.cache_saved_usd IS NULL
              AND r.created_at >= now() - interval '30 days'
            """
        )
        return Savings(**cur.fetchone())


@router.post("/test", summary="질문이 어느 모델로 갈지 시험")
def test_route(question: Question) -> Choice:
    """모델은 부르지 않고 질문도 남기지 않는다."""
    if not ROUTER_URL:
        raise HTTPException(503, "라우터 주소(ROUTER_URL) 설정 필요")
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        row = read_settings(cur)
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
        answer = response.json()
        return choose(answer, USE_LEARNED, row["is_on"], row["fast_threshold"])
    except (httpx2.HTTPError, httpx2.InvalidURL, ValueError, KeyError) as error:
        raise HTTPException(503, "라우터 연결 실패. 잠시 후 다시 시도") from error
