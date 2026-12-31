from datetime import datetime
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import BaseModel, ConfigDict

from app.auth import AllowedTeams, require_admin
from app.db import connect
from app.limits import MONTH_START, Budget
from app.teams import TeamId

router = APIRouter(dependencies=[Depends(require_admin)], tags=["서비스"])

ServiceId = Annotated[int, Path(ge=1, le=2**63 - 1)]

# id가 비어 있으면 모든 서비스를, teams가 있으면 그 팀의 서비스만 고른다
SELECT = SQL(
    """
    WITH used AS (
        SELECT k.service_id, sum(r.budget_usd) AS used_usd, sum(r.cost_usd) AS cost_usd,
               count(*) AS requests
        FROM request_logs r JOIN api_keys k ON k.id = r.api_key_id
        WHERE r.created_at >= {} GROUP BY k.service_id
    )
    SELECT s.id, s.team_id, t.name AS team, s.name, s.monthly_limit_usd,
           s.billed_to, s.created_at,
           COALESCE(u.used_usd, 0) AS used_usd, COALESCE(u.cost_usd, 0) AS cost_usd,
           round(COALESCE(u.used_usd, 0) * 100 / NULLIF(s.monthly_limit_usd, 0), 1)
               AS used_percent,
           COALESCE(u.requests, 0) AS requests
    FROM services s
    JOIN teams t ON t.id = s.team_id
    LEFT JOIN used u ON u.service_id = s.id
    WHERE (%(id)s::bigint IS NULL OR s.id = %(id)s)
      AND (%(teams)s::bigint[] IS NULL OR s.team_id = ANY(%(teams)s))
    ORDER BY t.name, s.name
    """
).format(MONTH_START)


# owner_team은 운영하는 팀, user_team은 질문한 직원의 팀이 돈을 낸다
BilledTo = Literal["owner_team", "user_team"]


class Service(BaseModel):
    id: int
    team_id: int
    team: str
    name: str
    monthly_limit_usd: Decimal | None  # 비어 있으면 한도가 없다
    billed_to: BilledTo
    # 아래는 이번 달에 끝난 요청을 더한 값이다
    used_usd: Decimal  # 한도에서 뺀 금액. 비용을 모르는 요청은 최대 비용으로 센다
    cost_usd: Decimal  # 공급사가 알려준 실제 비용
    used_percent: float | None  # 한도가 없거나 0이면 비어 있다
    requests: int
    created_at: datetime


class ServiceLimit(BaseModel):
    model_config = ConfigDict(extra="forbid")

    monthly_limit_usd: Budget | None  # null을 보내면 한도를 없앤다


class Billing(BaseModel):
    model_config = ConfigDict(extra="forbid")

    billed_to: BilledTo


@router.get("/services", summary="서비스 목록과 이번 달 사용량")
def list_services(teams: AllowedTeams) -> list[Service]:
    """서비스는 키를 발급할 때 등록된다. 키를 교체해도 서비스는 그대로다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(SELECT, {"id": None, "teams": teams})
        return [Service(**row) for row in cur]


@router.put(
    "/teams/{team_id}/services/{service_id}/limit", summary="서비스 한도 정하기"
)
def set_service_limit(
    team_id: TeamId, service_id: ServiceId, body: ServiceLimit
) -> Service:
    """다음 요청부터 바로 적용된다. 한도를 다 쓰면 이 서비스의 요청만 막는다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "UPDATE services SET monthly_limit_usd = %s WHERE id = %s AND team_id = %s",
            (body.monthly_limit_usd, service_id, team_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(404, "서비스를 찾을 수 없습니다")
        cur.execute(SELECT, {"id": service_id, "teams": None})
        return Service(**cur.fetchone())


@router.put("/services/{service_id}/billing", summary="서비스의 비용을 낼 팀 정하기")
def set_billing(service_id: ServiceId, body: Billing) -> Service:
    """다음 요청부터 바로 적용된다. 이미 쓴 금액은 그때 낸 팀에 남는다.

    비용을 다른 팀에 넘기는 일이라 전체 관리자만 할 수 있다.
    user_team이면 사번이 없거나 명단에 없는 직원의 요청은 거부한다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "UPDATE services SET billed_to = %s WHERE id = %s",
            (body.billed_to, service_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(404, "서비스를 찾을 수 없습니다")
        cur.execute(SELECT, {"id": service_id, "teams": None})
        return Service(**cur.fetchone())
