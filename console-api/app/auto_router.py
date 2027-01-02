"""콘솔의 모델 라우팅 화면. 설정, 질문 시험, 절감액, 라우팅 기록.

설정은 gateway-api(router_settings.go)가 prism-auto 요청마다 읽는다.
"""

import os
from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Annotated, Literal
from uuid import UUID

import httpx2
from fastapi import APIRouter, Depends, HTTPException, Query
from psycopg.rows import dict_row
from pydantic import BaseModel, Field

from app.auth import AllowedTeams, require_admin
from app.db import connect
from app.exports import MAX_ROWS

router = APIRouter(
    prefix="/router", dependencies=[Depends(require_admin)], tags=["모델 라우팅"]
)

# gateway-api와 같은 값이어야 시험 결과가 실제 요청과 같다
ROUTER_URL = os.environ.get("ROUTER_URL", "").rstrip("/")
USE_LEARNED = os.environ.get("ROUTER_USE_LEARNED", "").strip().lower() == "true"
# 라우터가 규칙만으로 고성능에 보내는 이유. 학습한 라우터의 판단보다 먼저다
RULES = {"tool_use", "complex_input", "empty_query"}
# 저비용으로 보내는 정도. 괄호는 학습에 쓰지 않은 한국어 업무 질문 3,000건에서 저비용으로 간 대략의 비율이다
LEVELS: dict[int, float | None] = {
    1: 0.7485,  # 20%
    2: 0.7326,  # 35%
    3: None,  # 50%. 라우터의 기본값(learned.json)
    4: 0.5633,  # 65%
    5: 0.5296,  # 80%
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
    score: float | None = None  # 높을수록 저비용 모델로 충분할 가능성이 크다
    threshold: float | None = None  # 점수가 이 값 이상이면 저비용
    factors: dict[str, float] | None = None  # 점수를 움직인 특징. 양수는 저비용 쪽


class Savings(BaseModel):
    """최근 30일의 prism-auto 요청. 금액은 달러이고 JSON에서는 문자열이다."""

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
    return Choice(
        alias=learned,
        reason="learned_router",
        score=answer["learned_score"],
        threshold=(
            threshold if threshold is not None else answer.get("learned_threshold")
        ),
        factors=answer.get("learned_factors"),
    )


def features_of(text: str) -> dict:
    """gateway-api의 router.go(extractRoutePayload)와 같은 방법으로 센다.

    다르게 세면 긴 코드처럼 규칙에 걸리는 질문의 시험 결과가 실제와 달라진다.
    """
    code_lines, in_code = 0, False
    for line in text.split("\n"):
        if line.strip().startswith("```"):
            in_code = not in_code
        elif in_code:
            code_lines += 1
    return {
        "char_len": len(text),
        "line_count": text.count("\n") + 1,
        "has_code_block": "```" in text,
        "code_lines": code_lines if "```" in text else 0,
    }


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
            WHERE r.requested_alias = 'prism-auto'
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
                "features": features_of(question.query),
            },
            timeout=3,
        )
        response.raise_for_status()
        answer = response.json()
        return choose(answer, USE_LEARNED, row["is_on"], row["fast_threshold"])
    except (httpx2.HTTPError, httpx2.InvalidURL, ValueError, KeyError) as error:
        raise HTTPException(503, "라우터 연결 실패. 잠시 후 다시 시도") from error


# 점수가 기준값에서 이만큼도 떨어지지 않으면 "애매함"으로 본다.
# 한국어 업무 질문 3,000건에서 약 30%가 여기에 든다
UNSURE = 0.05
Kind = Literal["clear", "unsure", "rule", "failed", "other"]

LOGS = """
    WITH logs AS (
        SELECT r.id, r.created_at AS at, COALESCE(s.name, k.name) AS service,
               COALESCE(mine.name, t.name) AS place,
               COALESCE(a.name, r.user_id) AS person, r.task_name,
               r.model_alias AS alias, r.provider_model AS model,
               r.route_reason AS reason, r.status_code, l.picked_alias, l.score,
               l.threshold, l.factors, l.router_version, l.took_ms,
               CASE
                   WHEN r.route_reason IN ('tool_use', 'complex_input', 'empty_query')
                       THEN 'rule'
                   WHEN r.route_reason IN ('router_timeout', 'router_fallback',
                                           'router_unconfigured') THEN 'failed'
                   WHEN r.route_reason = 'learned_router'
                        AND abs(l.score - l.threshold) < %(unsure)s THEN 'unsure'
                   WHEN r.route_reason = 'learned_router' THEN 'clear'
                   ELSE 'other'
               END AS kind
        FROM request_logs r
        JOIN teams t ON t.id = r.team_id
        JOIN api_keys k ON k.id = r.api_key_id
        LEFT JOIN services s ON s.id = k.service_id
        LEFT JOIN login_accounts a ON a.employee_no = r.user_id
        LEFT JOIN teams mine ON mine.id = a.team_id
        LEFT JOIN route_logs l ON l.request_id = r.id
        WHERE r.requested_alias = 'prism-auto'
          AND (%(teams)s::bigint[] IS NULL OR r.team_id = ANY(%(teams)s))
          AND (%(start)s::date IS NULL OR r.created_at
               >= %(start)s::date::timestamp AT TIME ZONE 'Asia/Seoul')
          AND (%(until)s::date IS NULL OR r.created_at
               < %(until)s::date::timestamp AT TIME ZONE 'Asia/Seoul')
    ), picked AS MATERIALIZED (
        SELECT * FROM logs
        WHERE (%(alias)s::text IS NULL OR alias = %(alias)s)
          AND (%(kind)s::text IS NULL OR kind = %(kind)s)
          AND (%(places)s::text[] IS NULL OR place = ANY(%(places)s))
          AND NOT EXISTS (
              SELECT 1 FROM unnest(%(words)s::text[]) word
              WHERE strpos(lower(concat_ws(' ', id, service, place, person, task_name,
                                           model)), word) = 0)
    )
"""
SORTS = {
    "at": "at",
    "service": "lower(service)",
    "place": "lower(place)",
    "person": "lower(person)",
    "alias": "alias",
    "kind": "kind",
    "score": "score",
    "took": "took_ms",
}


class RouteLog(BaseModel):
    """prism-auto 요청 하나의 판단. 질문과 답변 원문은 저장하지 않는다."""

    id: UUID  # 요청 ID
    at: datetime
    service: str
    place: str  # 직원이 지금 속한 부서. 직원을 모르면 돈을 낸 팀
    person: str | None
    task_name: str | None
    alias: str  # 실제로 보낸 별칭
    model: str | None
    reason: str | None
    kind: Kind
    status_code: int
    # 아래는 route_logs가 생기기 전의 요청이면 비어 있다
    picked_alias: str | None  # 라우터가 고른 별칭
    score: float | None
    threshold: float | None
    factors: dict[str, float] | None
    router_version: str | None
    took_ms: int | None


class RouteCounts(BaseModel):
    """기간 안의 모든 prism-auto 요청. 목록에서 거른 조건은 적용하지 않는다."""

    requests: int
    fast: int
    scored: int  # 점수로 판단한 요청 중 점수가 남아 있는 것
    unsure: int
    rule: int
    failed: int
    took_ms: float | None  # 판단 시간의 중앙값


class RoutePage(BaseModel):
    total: int  # 거른 조건에 맞는 요청. logs는 그중 한 쪽이다
    counts: RouteCounts
    logs: list[RouteLog]


@router.get("/logs", summary="라우팅 기록")
def list_logs(
    teams: AllowedTeams,
    query: Annotated[str, Query(max_length=200)] = "",
    place: Annotated[list[str] | None, Query(max_length=1000)] = None,  # 부서 이름들
    alias: Annotated[str | None, Query(max_length=100)] = None,
    kind: Kind | None = None,
    start: date | None = None,
    end: date | None = None,
    sort: Literal[
        "at", "service", "place", "person", "alias", "kind", "score", "took"
    ] = "at",
    is_down: bool = True,
    limit: Annotated[int, Query(ge=1, le=MAX_ROWS)] = 20,
    offset: Annotated[int, Query(ge=0, lt=2**31)] = 0,
) -> RoutePage:
    """start와 end는 한국 시각이고 비우면 그쪽으로 끝이 없다."""
    if any("\x00" in value for value in (query, alias or "", *(place or []))):
        raise HTTPException(422, "쓸 수 없는 글자가 있습니다")
    if end == date.max:
        end = None
    values = {
        "unsure": UNSURE,
        "teams": teams,
        "start": start,
        "until": end and end + timedelta(days=1),
        "alias": alias,
        "kind": kind,
        "places": place,
        "words": query.lower().split(),
        "limit": limit,
        "offset": offset,
    }
    order = f"{SORTS[sort]} {'DESC' if is_down else 'ASC'} NULLS LAST, at DESC, id"
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            LOGS
            + """
            SELECT (SELECT count(*) FROM picked) AS total, count(*) AS requests,
                   count(*) FILTER (WHERE alias = 'prism-fast') AS fast,
                   count(*) FILTER (WHERE kind IN ('clear', 'unsure')
                                    AND score IS NOT NULL) AS scored,
                   count(*) FILTER (WHERE kind = 'unsure') AS unsure,
                   count(*) FILTER (WHERE kind = 'rule') AS rule,
                   count(*) FILTER (WHERE kind = 'failed') AS failed,
                   percentile_cont(0.5) WITHIN GROUP (ORDER BY took_ms) AS took_ms
            FROM logs
            """,
            values,
        )
        counts = cur.fetchone()
        total = counts.pop("total")
        cur.execute(
            LOGS
            + f"SELECT * FROM picked ORDER BY {order} LIMIT %(limit)s OFFSET %(offset)s",
            values,
        )
        return RoutePage(total=total, counts=counts, logs=cur.fetchall())
