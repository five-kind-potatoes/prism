from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from psycopg.rows import dict_row
from pydantic import BaseModel

from app.auth import AllowedTeams, require_admin
from app.db import connect

router = APIRouter(
    prefix="/requests", dependencies=[Depends(require_admin)], tags=["요청 기록"]
)

SELECT = """
    SELECT r.id, t.name AS team, COALESCE(s.name, k.name) AS service, r.user_id, a.name AS employee, r.task_name, r.prompt_version,
           r.model_alias, r.requested_alias, r.route_reason, r.provider, r.provider_model, r.is_streaming,
           r.status_code, r.error_code, r.input_tokens, r.output_tokens, r.cost_usd,
           r.budget_usd, r.attempts, r.cache_saved_usd, r.cache_similarity,
           r.personal_info, r.logged_info, r.first_token_ms, r.latency_ms, r.created_at
    FROM request_logs r
    JOIN teams t ON t.id = r.team_id
    JOIN api_keys k ON k.id = r.api_key_id
    LEFT JOIN services s ON s.id = k.service_id
    LEFT JOIN login_accounts a ON a.employee_no = r.user_id
"""


class RequestLog(BaseModel):
    id: UUID
    team: str  # 돈을 낸 팀
    service: str
    user_id: str | None  # 서비스가 보낸 직원의 내부 ID
    employee: str | None  # 직원 명단에 있는 이름. 명단에 없으면 비어 있다
    task_name: str | None
    prompt_version: str | None
    model_alias: str
    requested_alias: str | None  # prism-auto처럼 라우터를 거친 요청이 처음 부른 별칭
    route_reason: str | None  # 라우터가 model_alias를 고른 이유
    provider: str | None
    provider_model: str | None
    is_streaming: bool
    status_code: int
    error_code: str | None
    input_tokens: int | None
    output_tokens: int | None
    cost_usd: Decimal | None  # 정확한 값을 지키려고 JSON에서는 문자열로 보낸다
    budget_usd: Decimal | None  # 예산에서 뺀 금액
    attempts: int | None  # LLM을 호출한 횟수
    cache_saved_usd: Decimal | None  # 저장한 답변을 보내 아낀 금액
    cache_similarity: float | None  # 저장한 질문과 비슷한 정도. 1이면 같다
    personal_info: dict[str, int] | None  # 막거나 가린 값의 종류와 개수
    logged_info: dict[str, int] | None  # 그대로 보내고 기록만 한 값의 종류와 개수
    first_token_ms: int | None
    latency_ms: int
    created_at: datetime


@router.get("", summary="최근 요청 목록")
def list_requests(
    teams: AllowedTeams,
    team_id: Annotated[int | None, Query(ge=1, le=2**63 - 1)] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
    privacy: Literal["blocked", "masked"] | None = None,
    start: date | None = None,
) -> list[RequestLog]:
    """privacy는 개인정보를 찾아 막은 요청이나 가린 요청만 고른다. 세는 방법은 stats.py와 같다.

    start를 보내면 그날(한국 시각)부터의 요청만 본다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SELECT
            + """
            WHERE (%(team_id)s::bigint IS NULL OR r.team_id = %(team_id)s)
              AND (%(teams)s::bigint[] IS NULL OR r.team_id = ANY(%(teams)s))
              AND (%(start)s::date IS NULL
                   OR r.created_at
                      >= %(start)s::date::timestamp AT TIME ZONE 'Asia/Seoul')
              AND (%(privacy)s::text IS NULL OR CASE %(privacy)s::text
                   WHEN 'blocked' THEN r.error_code = 'personal_info_blocked'
                   ELSE r.personal_info IS NOT NULL
                        AND r.error_code IS DISTINCT FROM 'personal_info_blocked'
                   END)
            ORDER BY r.created_at DESC LIMIT %(limit)s
            """,
            {
                "team_id": team_id,
                "teams": teams,
                "limit": limit,
                "privacy": privacy,
                "start": start,
            },
        )
        return [RequestLog(**row) for row in cur]


@router.get("/{request_id}", summary="요청 하나 보기")
def get_request(request_id: UUID, teams: AllowedTeams) -> RequestLog:
    """request_id는 AI 요청의 응답 헤더 X-Request-ID에 있다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SELECT
            + """
            WHERE r.id = %(id)s
              AND (%(teams)s::bigint[] IS NULL OR r.team_id = ANY(%(teams)s))
            """,
            {"id": request_id, "teams": teams},
        )
        row = cur.fetchone()
    if row is None:
        raise HTTPException(404, "요청 기록을 찾을 수 없습니다")
    return RequestLog(**row)
