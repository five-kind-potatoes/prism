import json
from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from psycopg.rows import dict_row
from pydantic import BaseModel

from app.auth import AllowedTeams, require_admin
from app.db import connect
from app.exports import MAX_ROWS

router = APIRouter(
    prefix="/requests", dependencies=[Depends(require_admin)], tags=["요청 기록"]
)

SELECT = """
    SELECT r.id, t.name AS team, COALESCE(s.name, k.name) AS service, r.user_id, a.name AS employee,
           COALESCE(mine.name, t.name) AS place, r.task_name, r.prompt_version,
           r.model_alias, r.requested_alias, r.route_reason, r.provider, r.provider_model, r.is_streaming,
           r.status_code, r.error_code, r.input_tokens, r.output_tokens, r.cost_usd,
           r.budget_usd, r.attempts,
           r.personal_info, r.logged_info, r.confidential_score, r.first_token_ms, r.latency_ms, r.created_at, r.run_id,
           r.exception_ids, r.answer_reuse, r.saved_usd, r.trimmed_turns
    FROM request_logs r
    JOIN teams t ON t.id = r.team_id
    JOIN api_keys k ON k.id = r.api_key_id
    LEFT JOIN services s ON s.id = k.service_id
    LEFT JOIN login_accounts a ON a.employee_no = r.user_id
    LEFT JOIN teams mine ON mine.id = a.team_id
"""


class RequestLog(BaseModel):
    id: UUID
    team: str  # 돈을 낸 팀
    service: str
    user_id: str | None  # 서비스가 보낸 직원의 내부 ID
    employee: str | None  # 직원 명단에 있는 이름. 명단에 없으면 비어 있다
    place: str  # 직원이 지금 속한 부서. 직원을 모르면 돈을 낸 팀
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
    personal_info: dict[str, int] | None  # 막거나 가린 값의 종류와 개수
    logged_info: dict[str, int] | None  # 그대로 보내고 기록만 한 값의 종류와 개수
    confidential_score: float | None  # 회사 기밀인 정도(0~1). 검사 전이면 빈다
    first_token_ms: int | None
    latency_ms: int
    created_at: datetime
    run_id: str | None = None
    exception_ids: list[int] | None = None  # 이 질문을 통과시킨 보안 예외 신청의 번호
    answer_reuse: Literal["same", "similar"] | None = None  # 저장한 답변을 다시 썼는지
    saved_usd: Decimal | None = None  # 다시 써서 아낀 금액
    trimmed_turns: int | None = None  # 대화가 길어 보내지 않은 앞부분의 질문 수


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


# error_code마다 정한 분류. 콘솔 화면의 RecentRequests.tsx와 같아야 한다.
# 여기 없는 것은 모델 공급사의 오류라 "응답 실패"다
ERROR_KINDS = {
    "personal_info_blocked": "개인정보 차단",
    "model_not_allowed": "모델 권한 없음",
    "rate_limited": "호출 한도 초과",
    "request_exceeds_rate_limit": "호출 한도 초과",
    "budget_exceeded": "예산 한도 초과",
    "service_limit_exceeded": "서비스 한도 초과",
    "employee_limit_exceeded": "직원 한도 초과",
    "org_budget_exceeded": "조직 예산 초과",
} | dict.fromkeys(
    [
        *("employee_required", "employee_not_found", "employee_inactive"),
        *("employee_team_missing", "employee_check_unavailable"),
        *("client_disconnected", "privacy_check_unavailable"),
        *("limit_check_unavailable", "cost_not_predictable"),
        *("unsupported_parameter", "internal_error"),
    ],
    "기타",
)

# 조건에 맞는 요청을 한 번만 읽어 건수와 한 쪽을 함께 구한다
SEARCH = """
    WITH logs AS (
        SELECT r.id, r.created_at AS at, r.user_id,
               COALESCE(s.name, k.name) AS service,
               COALESCE(mine.name, t.name) AS place,
               COALESCE(a.name, r.user_id) AS person, r.provider_model AS model,
               array_remove(CASE
                   WHEN r.error_code IS NOT NULL THEN ARRAY[
                       COALESCE(%(error_kinds)s::jsonb ->> r.error_code, '응답 실패'),
                       CASE WHEN r.personal_info IS NOT NULL
                                 AND r.error_code <> 'personal_info_blocked'
                            THEN '개인정보 마스킹' END]
                   WHEN r.attempts > 1 OR r.personal_info IS NOT NULL THEN ARRAY[
                       CASE WHEN r.attempts > 1 THEN '재시도 후 응답' END,
                       CASE WHEN r.personal_info IS NOT NULL
                            THEN '개인정보 마스킹' END]
                   WHEN r.answer_reuse IS NOT NULL THEN ARRAY['저장한 답변']
                   ELSE ARRAY['응답 완료']
               END, NULL) AS kinds
        FROM request_logs r
        JOIN teams t ON t.id = r.team_id
        JOIN api_keys k ON k.id = r.api_key_id
        LEFT JOIN services s ON s.id = k.service_id
        LEFT JOIN login_accounts a ON a.employee_no = r.user_id
        LEFT JOIN teams mine ON mine.id = a.team_id
        WHERE (%(teams)s::bigint[] IS NULL OR r.team_id = ANY(%(teams)s))
          AND (%(start)s::date IS NULL OR r.created_at
               >= %(start)s::date::timestamp AT TIME ZONE 'Asia/Seoul')
          AND (%(until)s::date IS NULL OR r.created_at
               < %(until)s::date::timestamp AT TIME ZONE 'Asia/Seoul')
    ), picked AS MATERIALIZED (
        SELECT * FROM logs
        WHERE (%(kind)s::text IS NULL OR %(kind)s = ANY(kinds))
          AND (%(places)s::text[] IS NULL OR place = ANY(%(places)s))
          AND NOT EXISTS (
              SELECT 1 FROM unnest(%(words)s::text[]) word
              WHERE strpos(lower(concat_ws(' ', id, service, place, person, user_id,
                                           model, array_to_string(kinds, ' '))),
                           word) = 0)
    )
    SELECT (SELECT count(*) FROM picked) AS total,
           ARRAY(SELECT id FROM picked ORDER BY {order}, at DESC, id
                 LIMIT %(limit)s OFFSET %(offset)s) AS ids
"""
SORTS = {
    "id": "id",
    "service": "lower(service)",
    "place": "lower(place)",
    "person": "lower(person)",
    "model": "lower(model)",
    "kind": "kinds[1]",
    "at": "at",
}


class RequestPage(BaseModel):
    total: int  # 고른 조건에 맞는 요청. requests는 그중 한 쪽이다
    requests: list[RequestLog]


@router.get("/search", summary="요청 찾기")
def search_requests(
    teams: AllowedTeams,
    query: Annotated[str, Query(max_length=200)] = "",
    kind: Annotated[str | None, Query(max_length=100)] = None,
    place: Annotated[list[str] | None, Query(max_length=1000)] = None,  # 부서 이름들
    start: date | None = None,
    end: date | None = None,
    sort: Literal["id", "service", "place", "person", "model", "kind", "at"] = "at",
    is_down: bool = True,
    limit: Annotated[int, Query(ge=1, le=MAX_ROWS)] = 20,
    offset: Annotated[int, Query(ge=0, lt=2**31)] = 0,
) -> RequestPage:
    """남아 있는 모든 요청에서 찾아 한 쪽씩 준다.

    query는 띄어 쓴 낱말이 모두 들어 있는 요청을 찾는다. start와 end는 한국 시각이고
    비우면 그쪽으로 끝이 없다. 값이 없는 칸은 어느 쪽으로 정렬해도 맨 뒤로 간다.
    """
    if any(value and "\x00" in value for value in (query, kind, *(place or []))):
        raise HTTPException(422, "쓸 수 없는 글자가 있습니다")
    if end == date.max:
        end = None
    order = f"{SORTS[sort]} {'DESC' if is_down else 'ASC'} NULLS LAST"
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SEARCH.format(order=order),
            {
                "error_kinds": json.dumps(ERROR_KINDS),
                "teams": teams,
                "start": start,
                "until": end and end + timedelta(days=1),
                "words": query.lower().split(),
                "kind": kind,
                "places": place,
                "limit": limit,
                "offset": offset,
            },
        )
        found = cur.fetchone()
        ids = found.pop("ids")
        cur.execute(
            SELECT + "WHERE r.id = ANY(%(ids)s) ORDER BY array_position(%(ids)s, r.id)",
            {"ids": ids},
        )
        return RequestPage(**found, requests=[RequestLog(**row) for row in cur])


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
