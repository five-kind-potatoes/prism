"""직원마다 한 달에 쓸 수 있는 최대 금액. 돈은 직원의 팀 예산에서 나간다.

질문한 직원의 팀이 비용을 내는 서비스와 직원용 키로 쓴 금액만 센다.
"""

from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import BaseModel, ConfigDict

from app.auth import CAN_LOG_IN, AllowedTeams, require_admin
from app.db import connect
from app.limits import MONTH_START, Budget
from app.teams import TEAM_COLUMNS, Team, TeamId

router = APIRouter(dependencies=[Depends(require_admin)], tags=["직원 한도"])

AccountId = Annotated[int, Path(ge=1, le=2**63 - 1)]

SELECT = SQL(
    """
    WITH used AS (
        SELECT account_id, sum(budget_usd) AS used_usd, count(*) AS requests
        FROM request_logs
        WHERE account_id IS NOT NULL AND created_at >= {} GROUP BY account_id
    ), people AS (
        SELECT a.id, a.employee_no, a.name, a.team_id, t.name AS team,
               a.monthly_limit_usd,
               COALESCE(a.monthly_limit_usd, t.default_user_limit_usd) AS limit_usd,
               COALESCE(u.used_usd, 0) AS used_usd, COALESCE(u.requests, 0) AS requests
        FROM login_accounts a
        JOIN teams t ON t.id = a.team_id
        LEFT JOIN used u ON u.account_id = a.id
        WHERE {} AND (%(id)s::bigint IS NULL OR a.id = %(id)s)
          AND (%(teams)s::bigint[] IS NULL OR a.team_id = ANY(%(teams)s))
    )
    SELECT *, round(used_usd * 100 / NULLIF(limit_usd, 0), 1) AS used_percent
    FROM people ORDER BY team, name, employee_no
    """
).format(MONTH_START, CAN_LOG_IN)


class EmployeeUsage(BaseModel):
    id: int
    employee_no: str
    name: str
    team_id: int
    team: str
    monthly_limit_usd: Decimal | None  # 이 직원에게 따로 정한 한도
    limit_usd: Decimal | None  # 실제로 적용되는 한도. 비어 있으면 한도가 없다
    # 아래는 이번 달에 끝난 요청을 더한 값이다. 달 중간에 팀을 옮겨도 이어진다
    used_usd: Decimal
    used_percent: float | None  # 한도가 없거나 0이면 비어 있다
    requests: int


class EmployeeLimit(BaseModel):
    model_config = ConfigDict(extra="forbid")

    monthly_limit_usd: Budget | None  # null을 보내면 팀의 기본 한도를 쓴다


class DefaultLimit(BaseModel):
    model_config = ConfigDict(extra="forbid")

    default_user_limit_usd: Budget | None  # null을 보내면 기본 한도를 없앤다


class KeyOwner(BaseModel):
    id: int
    employee_no: str
    name: str
    team_id: int


@router.get("/key-owners", summary="직원용 키를 받을 수 있는 직원")
def list_key_owners(teams: AllowedTeams) -> list[KeyOwner]:
    """키를 발급하는 사람은 예산을 볼 수 없어, 한도와 사용량 없이 이름만 보낸다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                "SELECT id, employee_no, name, team_id FROM login_accounts"
                " WHERE team_id IS NOT NULL AND {}"
                " AND (%(teams)s::bigint[] IS NULL OR team_id = ANY(%(teams)s))"
                " ORDER BY name, employee_no"
            ).format(CAN_LOG_IN),
            {"teams": teams},
        )
        return [KeyOwner(**row) for row in cur]


@router.get("/employee-limits", summary="직원별 한도와 이번 달 사용량")
def list_employee_limits(teams: AllowedTeams) -> list[EmployeeUsage]:
    """팀이 있고 사용 중인 직원만 보낸다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(SELECT, {"id": None, "teams": teams})
        return [EmployeeUsage(**row) for row in cur]


@router.put("/teams/{team_id}/employees/{account_id}/limit", summary="직원 한도 정하기")
def set_employee_limit(
    team_id: TeamId, account_id: AccountId, body: EmployeeLimit
) -> EmployeeUsage:
    """다음 요청부터 바로 적용된다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                "UPDATE login_accounts SET monthly_limit_usd = %s"
                " WHERE id = %s AND team_id = %s AND {}"
            ).format(CAN_LOG_IN),
            (body.monthly_limit_usd, account_id, team_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(404, "이 팀에서 직원을 찾을 수 없습니다")
        cur.execute(SELECT, {"id": account_id, "teams": None})
        return EmployeeUsage(**cur.fetchone())


@router.put("/teams/{team_id}/employee-limit", summary="팀원의 기본 한도 정하기")
def set_default_limit(team_id: TeamId, body: DefaultLimit) -> Team:
    """한도를 따로 정하지 않은 팀원 한 명마다 적용된다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                "UPDATE teams SET default_user_limit_usd = %s WHERE id = %s"
                " RETURNING {}"
            ).format(TEAM_COLUMNS),
            (body.default_user_limit_usd, team_id),
        )
        row = cur.fetchone()
    if row is None:
        raise HTTPException(404, "팀을 찾을 수 없습니다")
    return Team(**row)
