from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from psycopg import errors
from psycopg.rows import dict_row
from psycopg.sql import SQL, Identifier, Placeholder
from pydantic import BaseModel, ConfigDict, Field

from app.auth import AllowedTeams, require_admin
from app.db import connect
from app.synced import EditReason, check_edit, note_edit
from app.teams import KEY_COLUMNS, TEAM_COLUMNS, Key, KeyId, Team, TeamId

router = APIRouter(dependencies=[Depends(require_admin)], tags=["예산과 한도"])

PerMinute = Annotated[int, Field(ge=1, le=2**31 - 1)]
Budget = Annotated[Decimal, Field(ge=0, le=1_000_000, decimal_places=6)]

# 이번 달의 시작. 예산은 한국 시간으로 매달 1일 0시에 새로 시작한다
MONTH_START = SQL(
    "(date_trunc('month', now() AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul')"
)

# team_id가 비어 있으면 모든 팀을 센다
USAGE = SQL(
    """
    SELECT t.id AS team_id, t.name AS team,
           to_char(now() AT TIME ZONE 'Asia/Seoul', 'YYYY-MM') AS month,
           t.monthly_budget_usd,
           COALESCE(sum(r.budget_usd), 0) AS used_usd,
           COALESCE(sum(r.cost_usd), 0) AS cost_usd,
           round(COALESCE(sum(r.budget_usd), 0) * 100
                 / NULLIF(t.monthly_budget_usd, 0), 1) AS used_percent,
           count(r.id) AS requests
    FROM teams t
    LEFT JOIN request_logs r ON r.team_id = t.id AND r.created_at >= {}
    WHERE %(team_id)s::bigint IS NULL OR t.id = %(team_id)s
    GROUP BY t.id
    ORDER BY t.id
    """
).format(MONTH_START)

# 조직마다 아래 조직의 사용량을 더한다. 게이트웨이도 같은 org_members로 예산을 확인한다
ORG_USAGE = SQL(
    """
    WITH used AS ({}), org AS (
        SELECT u.team_id, count(*) - 1 AS below, sum(b.used_usd) AS org_used_usd
        FROM used u CROSS JOIN LATERAL org_members(u.team_id) m
        JOIN used b ON b.team_id = m.id
        GROUP BY u.team_id
    )
    SELECT used.*, org.below, org.org_used_usd, t.org_budget_usd,
           round(org.org_used_usd * 100 / NULLIF(t.org_budget_usd, 0), 1)
               AS org_used_percent,
           tight.left_usd AS org_left_usd, tight.id AS org_left_by_id,
           tight.name AS org_left_by
    FROM used JOIN org USING (team_id) JOIN teams t ON t.id = used.team_id
    LEFT JOIN LATERAL (
        SELECT o.id, o.name, o.org_budget_usd - up.org_used_usd AS left_usd
        FROM org_line(used.team_id) line
        JOIN teams o ON o.id = line.id JOIN org up ON up.team_id = line.id
        WHERE o.org_budget_usd IS NOT NULL
        ORDER BY left_usd, line.depth LIMIT 1
    ) tight ON true
    ORDER BY used.team_id
    """
).format(USAGE)


class KeyLimits(BaseModel):
    """바꿀 항목만 보낸다."""

    model_config = ConfigDict(extra="forbid")

    requests_per_minute: PerMinute | None = None
    tokens_per_minute: PerMinute | None = None


class TeamLimits(KeyLimits):
    monthly_budget_usd: Budget | None = None
    # 100%에서 block=차단, downgrade=차단(80%부터 low_cost_alias로 전환), notify=알림만
    on_limit: Literal["block", "downgrade", "notify"] | None = None
    low_cost_alias: str | None = None
    reason: EditReason = None


class OrgBudget(BaseModel):
    model_config = ConfigDict(extra="forbid")

    org_budget_usd: Budget | None  # null을 보내면 확인하지 않는다
    reason: EditReason = None


class Usage(BaseModel):
    month: str
    monthly_budget_usd: Decimal
    used_usd: Decimal  # 예산에서 뺀 금액. 비용을 모르는 요청은 최대 비용으로 센다
    cost_usd: Decimal  # 공급사가 알려준 실제 비용
    used_percent: float | None  # 예산이 0이면 비어 있다
    requests: int


class TeamUsage(Usage):
    team_id: int
    team: str
    # 아래 조직까지 합친 값. 아래 조직이 없으면 이 팀의 값과 같다
    below: int  # 아래 조직의 수
    org_budget_usd: Decimal | None
    org_used_usd: Decimal
    org_used_percent: float | None  # 예산이 없거나 0이면 비어 있다
    # 자신부터 맨 위 조직까지, 조직 전체 예산이 가장 적게 남은 곳. 정한 곳이 없으면 비어 있다.
    # 위 조직을 볼 수 없는 팀장도 무엇 때문에 막히는지 알 수 있게 이름을 함께 보낸다
    org_left_usd: Decimal | None  # 이미 넘었으면 0보다 작다
    org_left_by_id: int | None
    org_left_by: str | None


class UserUsage(BaseModel):
    user_id: str | None  # 서비스가 보낸 직원 ID. 보내지 않은 요청은 null로 모은다
    requests: int
    input_tokens: int
    output_tokens: int
    used_usd: Decimal  # 예산에서 뺀 금액. 모두 더하면 팀 사용량과 같다
    cost_usd: Decimal


class Alert(BaseModel):
    team: str
    is_org: bool  # 아래 조직까지 합친 예산의 알림인지. false면 그 팀의 예산이다
    month: date
    budget_usd: Decimal
    used_usd: Decimal
    created_at: datetime


class UsageAlert(BaseModel):
    team: str
    day: date
    used_usd: Decimal  # 알릴 때까지 그날 쓴 금액
    usual_usd: Decimal | None  # 평소 하루에 쓰는 금액. 쓴 날이 적으면 비어 있다
    top_service: str | None  # 그날 가장 많이 쓴 서비스
    top_usd: Decimal | None
    created_at: datetime


def set_clause(body: BaseModel) -> tuple[SQL, dict]:
    """보낸 항목만 바꾸는 SET 절을 만든다."""
    values = body.model_dump(exclude_none=True, exclude={"reason"})
    if not values:
        raise HTTPException(422, "바꿀 항목을 하나 이상 보내야 합니다")
    parts = [SQL("{} = {}").format(Identifier(k), Placeholder(k)) for k in values]
    return SQL(", ").join(parts), values


@router.patch("/teams/{team_id}/limits", summary="팀 한도 바꾸기")
def set_team_limits(team_id: TeamId, body: TeamLimits, request: Request) -> Team:
    """보낸 항목만 바꾼다. 다음 요청부터 바로 적용된다."""
    changes, values = set_clause(body)
    try:
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            is_synced = body.monthly_budget_usd is not None and check_edit(
                cur, team_id, "budget", body.reason
            )
            cur.execute(
                SQL("UPDATE teams SET {} WHERE id = %(id)s RETURNING {}").format(
                    changes, TEAM_COLUMNS
                ),
                values | {"id": team_id},
            )
            row = cur.fetchone()
            if is_synced:
                note_edit(cur, team_id, "budget", request.state.actor, body.reason)
    except errors.ForeignKeyViolation as error:
        raise HTTPException(422, "low_cost_alias가 등록되지 않은 별칭입니다") from error
    except errors.CheckViolation as error:
        raise HTTPException(
            422, "downgrade를 쓰려면 low_cost_alias도 정해야 합니다"
        ) from error
    if row is None:
        raise HTTPException(404, "팀을 찾을 수 없습니다")
    return Team(**row)


@router.put("/teams/{team_id}/org-budget", summary="조직 전체 예산 정하기")
def set_org_budget(team_id: TeamId, body: OrgBudget, request: Request) -> Team:
    """이 팀과 아래 조직이 함께 쓰는 예산. 넘으면 아래 팀의 요청도 모두 거부한다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        is_synced = check_edit(cur, team_id, "budget", body.reason)
        cur.execute(
            SQL(
                "UPDATE teams SET org_budget_usd = %s WHERE id = %s RETURNING {}"
            ).format(TEAM_COLUMNS),
            (body.org_budget_usd, team_id),
        )
        row = cur.fetchone()
        if is_synced:
            note_edit(cur, team_id, "budget", request.state.actor, body.reason)
    if row is None:
        raise HTTPException(404, "팀을 찾을 수 없습니다")
    return Team(**row)


@router.patch("/teams/{team_id}/keys/{key_id}/limits", summary="키 한도 바꾸기")
def set_key_limits(team_id: TeamId, key_id: KeyId, body: KeyLimits) -> Key:
    """보낸 항목만 바꾼다. 다음 요청부터 바로 적용된다."""
    changes, values = set_clause(body)
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                "UPDATE api_keys SET {} WHERE id = %(id)s AND team_id = %(team_id)s"
                " RETURNING {}"
            ).format(changes, KEY_COLUMNS),
            values | {"id": key_id, "team_id": team_id},
        )
        row = cur.fetchone()
    if row is None:
        raise HTTPException(404, "키를 찾을 수 없습니다")
    return Key(**row)


@router.get("/usage", summary="모든 팀의 사용량")
def list_usage(teams: AllowedTeams) -> list[TeamUsage]:
    """팀마다 따로 부르지 않고 한 번에 본다. 콘솔의 예산 화면과 홈이 쓴다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(ORG_USAGE, {"team_id": None})
        rows = cur.fetchall()
    return [
        TeamUsage(**row) for row in rows if teams is None or row["team_id"] in teams
    ]


@router.get("/teams/{team_id}/usage", summary="팀 사용량 보기")
def get_usage(team_id: TeamId) -> Usage:
    """이번 달에 끝난 요청을 더한 값이다. 아직 답변 중인 요청은 들어 있지 않다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(USAGE, {"team_id": team_id})
        row = cur.fetchone()
    if row is None:
        raise HTTPException(404, "팀을 찾을 수 없습니다")
    return Usage(**row)


@router.get("/teams/{team_id}/usage/users", summary="직원별 사용량 보기")
def get_user_usage(team_id: TeamId) -> list[UserUsage]:
    """이번 달에 끝난 요청을 직원별로 더해, 많이 쓴 순서로 보여준다.

    직원 ID는 서비스가 보낸 값이라 본인인지 확인된 것은 아니다. 통계에만 쓴다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT 1 FROM teams WHERE id = %s", (team_id,))
        if cur.fetchone() is None:
            raise HTTPException(404, "팀을 찾을 수 없습니다")
        cur.execute(
            SQL(
                """
                SELECT user_id,
                       count(*) AS requests,
                       COALESCE(sum(input_tokens), 0) AS input_tokens,
                       COALESCE(sum(output_tokens), 0) AS output_tokens,
                       COALESCE(sum(budget_usd), 0) AS used_usd,
                       COALESCE(sum(cost_usd), 0) AS cost_usd
                FROM request_logs
                WHERE team_id = %s AND created_at >= {}
                GROUP BY user_id
                ORDER BY used_usd DESC, user_id
                """
            ).format(MONTH_START),
            (team_id,),
        )
        return [UserUsage(**row) for row in cur]


@router.get("/budget-alerts", summary="예산 알림 목록")
def list_alerts(
    teams: AllowedTeams, limit: Annotated[int, Query(ge=1, le=100)] = 20
) -> list[Alert]:
    """예산의 80%를 넘은 팀과 조직이다. 같은 달에 같은 예산으로는 한 번만 알린다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT t.name AS team, a.is_org, a.month, a.budget_usd, a.used_usd, a.created_at
            FROM budget_alerts a JOIN teams t ON t.id = a.team_id
            WHERE %(teams)s::bigint[] IS NULL OR t.id = ANY(%(teams)s)
            ORDER BY a.created_at DESC LIMIT %(limit)s
            """,
            {"teams": teams, "limit": limit},
        )
        return [Alert(**row) for row in cur]


@router.get("/usage-alerts", summary="갑자기 늘어난 사용량 알림 목록")
def list_usage_alerts(
    teams: AllowedTeams, limit: Annotated[int, Query(ge=1, le=100)] = 20
) -> list[UsageAlert]:
    """평소보다 하루에 세 배 넘게 쓴 팀이다. 팀마다 하루에 한 번만 알린다.

    게이트웨이가 5분마다 확인한다. 기준은 gateway-api의 spike.go에 있다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT t.name AS team, a.day, a.used_usd, a.usual_usd,
                   a.top_service, a.top_usd, a.created_at
            FROM usage_alerts a JOIN teams t ON t.id = a.team_id
            WHERE %(teams)s::bigint[] IS NULL OR t.id = ANY(%(teams)s)
            ORDER BY a.created_at DESC LIMIT %(limit)s
            """,
            {"teams": teams, "limit": limit},
        )
        return [UsageAlert(**row) for row in cur]
