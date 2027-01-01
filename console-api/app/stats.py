from datetime import date, timedelta
from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from psycopg.rows import dict_row
from pydantic import BaseModel

from app.auth import AllowedTeams, require_admin
from app.db import connect

router = APIRouter(
    prefix="/stats", dependencies=[Depends(require_admin)], tags=["통계"]
)

MAX_DAYS = 92

# 규칙대로 막은 요청과 사용자가 끊은 요청. 고장이 아니므로 실패로 세지 않는다
NOT_FAILED = [
    "personal_info_blocked",
    "model_not_allowed",
    "rate_limited",
    "request_exceeds_rate_limit",
    "budget_exceeded",
    "service_limit_exceeded",
    "employee_limit_exceeded",
    "org_budget_exceeded",
    "employee_required",
    "employee_not_found",
    "employee_inactive",
    "employee_team_missing",
    "cost_not_predictable",
    "unsupported_parameter",
    "client_disconnected",
]


class Sum(BaseModel):
    requests: int = 0
    failed: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    cost_usd: Decimal = Decimal(0)  # 공급사가 알려준 실제 비용
    saved_usd: Decimal = Decimal(0)  # 저장한 답변을 다시 써서 아낀 금액
    average_latency_ms: int | None = None  # AI가 답변을 마친 요청만. 없으면 비어 있다
    blocked: int = 0  # 개인정보 때문에 막은 요청
    masked: int = 0  # 개인정보를 가리고 보낸 요청


class DaySum(Sum):
    day: date


class NamedSum(Sum):
    name: str | None  # 모델을 부르기 전에 끝났거나 직원 ID가 없으면 비어 있다
    # 서비스면 운영하는 팀, 직원이면 돈을 낸 팀. 나머지는 비어 있다
    team: str | None = None
    # 직원에만 있다. 직원 명단에 없으면 비어 있다
    employee: str | None = None
    employee_team: str | None = None


class Stats(BaseModel):
    total: Sum
    days: list[DaySum]  # 요청이 없는 날도 0으로 넣는다
    teams: list[NamedSum]
    services: list[NamedSum]
    models: list[NamedSum]
    users: list[NamedSum]


# GROUPING은 묶는 데 쓰지 않은 열을 1로 표시한다. 어떤 기준으로 묶은 줄인지 이 값으로 안다
GROUPS = {
    0b111111: "total",
    0b011111: "days",
    0b101111: "teams",
    0b110011: "services",
    0b111101: "models",
    0b101110: "users",
}
NAME_COLUMN = {"teams": "team", "services": "service", "models": "model"}

QUERY = """
    WITH logs AS (
        SELECT (r.created_at AT TIME ZONE 'Asia/Seoul')::date AS day,
               t.name AS team, o.name AS owner,
               COALESCE(s.name, k.name) AS service, r.provider_model AS model, r.user_id,
               r.error_code, r.input_tokens, r.output_tokens, r.cost_usd,
               r.latency_ms, r.personal_info, r.answer_reuse, r.saved_usd
        FROM request_logs r
        JOIN teams t ON t.id = r.team_id
        JOIN api_keys k ON k.id = r.api_key_id
        JOIN teams o ON o.id = k.team_id
        LEFT JOIN services s ON s.id = k.service_id
        WHERE r.created_at >= %(start)s::date::timestamp AT TIME ZONE 'Asia/Seoul'
          AND r.created_at < %(until)s::date::timestamp AT TIME ZONE 'Asia/Seoul'
          AND (%(team_id)s::bigint IS NULL OR r.team_id = %(team_id)s)
          AND (%(teams)s::bigint[] IS NULL OR r.team_id = ANY(%(teams)s))
    )
    SELECT GROUPING(day, team, owner, service, model, user_id) AS kind,
           day, team, owner, service, model, user_id,
           count(*) AS requests,
           count(*) FILTER (WHERE error_code <> ALL(%(not_failed)s)) AS failed,
           COALESCE(sum(input_tokens), 0) AS input_tokens,
           COALESCE(sum(output_tokens), 0) AS output_tokens,
           COALESCE(sum(cost_usd), 0) AS cost_usd,
           COALESCE(sum(saved_usd), 0) AS saved_usd,
           round(avg(latency_ms)
               FILTER (WHERE error_code IS NULL AND answer_reuse IS NULL))::int
               AS average_latency_ms,
           count(*) FILTER (WHERE error_code = 'personal_info_blocked') AS blocked,
           count(*) FILTER (WHERE personal_info IS NOT NULL
               AND error_code IS DISTINCT FROM 'personal_info_blocked') AS masked
    FROM logs
    GROUP BY GROUPING SETS
        ((), (day), (team), (owner, service), (model), (team, user_id))
    ORDER BY cost_usd DESC, requests DESC, team, owner, service, model, user_id
"""


def count_days(start: date, end: date) -> int:
    """start부터 end까지의 날짜 수. 셀 수 없는 기간이면 거절한다."""
    days = (end - start).days + 1
    if not 1 <= days <= MAX_DAYS:
        raise HTTPException(422, f"기간은 1일부터 {MAX_DAYS}일까지 고를 수 있습니다")
    if end == date.max:
        raise HTTPException(422, "날짜를 확인해 주세요")
    return days


@router.get("/usage", summary="기간별 사용량 합계")
def get_stats(
    teams: AllowedTeams,
    start: date,
    end: date,
    team_id: Annotated[int | None, Query(ge=1, le=2**63 - 1)] = None,
) -> Stats:
    """start부터 end까지(그날도 포함, 한국 시간) 끝난 요청을 더한다.

    전체, 날짜, 팀, 서비스, 모델, 직원별 합계를 비용이 큰 순서로 보낸다.
    """
    days = count_days(start, end)
    found: dict[str, list[dict]] = {name: [] for name in GROUPS.values()}
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            QUERY,
            {
                "start": start,
                "until": end + timedelta(days=1),
                "team_id": team_id,
                "teams": teams,
                "not_failed": NOT_FAILED,
            },
        )
        for row in cur:
            found[GROUPS[row["kind"]]].append(row)
        cur.execute(
            """
            SELECT a.employee_no, a.name AS employee, t.name AS employee_team
            FROM login_accounts a LEFT JOIN teams t ON t.id = a.team_id
            WHERE a.employee_no = ANY(%s)
            """,
            ([row["user_id"] for row in found["users"]],),
        )
        employees = {row.pop("employee_no"): row for row in cur}
    by_day = {row["day"]: row for row in found["days"]}
    every_day = [start + timedelta(days=i) for i in range(days)]

    def named(group: str) -> list[NamedSum]:
        column = NAME_COLUMN.get(group, "user_id")
        team_column = {"services": "owner", "users": "team"}.get(group)
        return [
            NamedSum(
                **row
                | {
                    "name": row[column],
                    "team": row[team_column] if team_column else None,
                }
                | (employees.get(row["user_id"], {}) if group == "users" else {})
            )
            for row in found[group]
        ]

    return Stats(
        total=Sum(**found["total"][0]),
        days=[DaySum(**by_day.get(day, {}) | {"day": day}) for day in every_day],
        teams=named("teams"),
        services=named("services"),
        models=named("models"),
        users=named("users"),
    )
