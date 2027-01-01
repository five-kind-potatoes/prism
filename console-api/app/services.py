from datetime import datetime
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import BaseModel, ConfigDict, Field

from app.auth import AllowedTeams, require_admin
from app.db import connect
from app.limits import MONTH_START, Budget
from app.teams import EMPLOYEE_SERVICE, TeamId

router = APIRouter(dependencies=[Depends(require_admin)], tags=["서비스"])

ServiceId = Annotated[int, Path(ge=1, le=2**63 - 1)]

# id가 비어 있으면 모든 서비스를, teams가 있으면 그 팀의 서비스만 고른다
SELECT = SQL(
    """
    WITH used AS (
        SELECT k.service_id, sum(r.budget_usd) AS used_usd, sum(r.cost_usd) AS cost_usd,
               count(*) AS requests,
               count(r.answer_reuse) AS reused, sum(r.saved_usd) AS saved_usd
        FROM request_logs r JOIN api_keys k ON k.id = r.api_key_id
        WHERE r.created_at >= {} GROUP BY k.service_id
    )
    SELECT s.id, s.team_id, t.name AS team, s.name, s.monthly_limit_usd,
           s.billed_to, s.created_at,
           COALESCE(u.used_usd, 0) AS used_usd, COALESCE(u.cost_usd, 0) AS cost_usd,
           round(COALESCE(u.used_usd, 0) * 100 / NULLIF(s.monthly_limit_usd, 0), 1)
               AS used_percent,
           COALESCE(u.requests, 0) AS requests,
           s.answer_reuse, s.answer_reuse_minutes, s.keep_turns,
           COALESCE(u.reused, 0) AS reused, COALESCE(u.saved_usd, 0) AS saved_usd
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
# same은 같은 질문, similar는 말투만 다른 질문까지 저장한 답변을 다시 쓴다
AnswerReuse = Literal["off", "same", "similar"]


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
    answer_reuse: AnswerReuse
    answer_reuse_minutes: int  # 답변을 저장해 두는 시간(분)
    keep_turns: int | None  # 긴 대화에서 남길 최근 질문 수. 비어 있으면 줄이지 않는다
    reused: int  # 저장한 답변을 다시 쓴 요청
    saved_usd: Decimal  # 다시 써서 아낀 금액
    created_at: datetime


class ServiceLimit(BaseModel):
    model_config = ConfigDict(extra="forbid")

    monthly_limit_usd: Budget | None  # null을 보내면 한도를 없앤다


class Billing(BaseModel):
    model_config = ConfigDict(extra="forbid")

    billed_to: BilledTo


class Saving(BaseModel):
    model_config = ConfigDict(extra="forbid")

    answer_reuse: AnswerReuse
    answer_reuse_minutes: Annotated[int, Field(ge=10, le=1440)] = 60
    keep_turns: Annotated[int, Field(ge=5, le=100)] | None = None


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


@router.put("/services/{service_id}/saving", summary="서비스의 비용 줄이기 정하기")
def set_saving(service_id: ServiceId, body: Saving) -> Service:
    """다음 요청부터 바로 적용된다. 바꾸면 그동안 저장한 답변은 쓰지 않는다.

    답변을 저장하는 일이라 전체 관리자만 할 수 있다. 사람마다 답이 달라지는 서비스에는 켜면 안 된다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT name FROM services WHERE id = %s", (service_id,))
        service = cur.fetchone()
        if service is None:
            raise HTTPException(404, "서비스를 찾을 수 없습니다")
        if body.answer_reuse != "off" and service["name"] == EMPLOYEE_SERVICE:
            raise HTTPException(
                422, "직원 개인이 쓰는 키의 답변은 다른 사람에게 다시 쓸 수 없습니다"
            )
        cur.execute(
            """
            UPDATE services SET answer_reuse = %s, answer_reuse_minutes = %s,
                   keep_turns = %s, answer_reuse_version = answer_reuse_version + 1
            WHERE id = %s
            """,
            (
                body.answer_reuse,
                body.answer_reuse_minutes,
                body.keep_turns,
                service_id,
            ),
        )
        cur.execute(SELECT, {"id": service_id, "teams": None})
        return Service(**cur.fetchone())


@router.post("/services/{service_id}/saved-answers/clear", summary="저장한 답변 비우기")
def clear_answers(service_id: ServiceId) -> Service:
    """규정이 바뀌었을 때 쓴다. 다음 요청부터 AI가 새로 답한다.

    옛 답변은 찾을 수 없게 되고, 저장하는 시간이 지나면 Redis에서 지워진다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "UPDATE services SET answer_reuse_version = answer_reuse_version + 1"
            " WHERE id = %s",
            (service_id,),
        )
        if cur.rowcount == 0:
            raise HTTPException(404, "서비스를 찾을 수 없습니다")
        cur.execute(SELECT, {"id": service_id, "teams": None})
        return Service(**cur.fetchone())
