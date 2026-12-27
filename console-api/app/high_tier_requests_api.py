"""고성능 업무 신청 API. 직원이 특정 업무에 고성능 모델을 쓰게 해 달라고 낸 신청을 승인하거나 반려한다(A3-12).

규칙과 응답 설명은 docs/high-tier-requests.md에 있다.
"""

from datetime import date, datetime, timedelta
from math import ceil
from typing import Annotated, Literal

import psycopg
from fastapi import APIRouter, Query
from pydantic import BaseModel, ConfigDict

from app import budget_request_store as request_store
from app import budget_requests_api as requests
from app import budget_store as store
from app import budget_temp as temp
from app import budgets_api as budgets
from app import high_tier_temp
from app.budgets_api import BudgetError, UserId

router = APIRouter(
    prefix="/api/admin/high-tier-requests",
    tags=["고성능 업무 신청"],
    route_class=budgets.BudgetRoute,
    responses={
        status: {"model": budgets.ErrorOut, "description": text}
        for status, text in {**budgets.ERRORS, 404: "없는 신청, 다른 팀의 것", 409: "이미 처리됨, 켜진 고성능 모델이 없음"}.items()
    },
)

LONGEST = timedelta(days=365)  # 날짜를 잘못 넣어 몇 년씩 승인하지 않게 한다

# previous_ends_on: 같은 업무로 이미 승인받아 쓰고 있던 기간의 마지막 날. 있으면 연장 신청이다.
# 끝난 신청은 처리한 날을 기준으로 본다.
REQUESTS = request_store.requests_sql(
    """d.work_type_id, d.custom_work, d.requested_ends_on, d.ends_on,
           (SELECT category FROM work_types WHERE id = d.work_type_id) AS work_category,
           coalesce(d.custom_work, (SELECT name FROM work_types WHERE id = d.work_type_id)) AS work_name,
           (SELECT max(p.ends_on) FROM high_tier_requests p JOIN approval_requests pr ON pr.id = p.approval_request_id
            WHERE pr.user_id = r.user_id AND pr.status = 'approved' AND pr.id <> r.id
              AND p.work_type_id = d.work_type_id AND p.custom_work IS NOT DISTINCT FROM d.custom_work
              AND pr.closed_at < coalesce(r.closed_at, 'infinity')
              AND p.ends_on >= coalesce((r.closed_at AT TIME ZONE 'Asia/Seoul')::date, %(today)s)) AS previous_ends_on""",
    "high_tier_requests",
)


class Approval(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ends_on: date
    comment: requests.Text = ""


class RequestOut(BaseModel):
    request_id: int
    user_id: int
    user_name: str
    organization_id: int
    organization_name: str
    work_category: str
    work_name: str
    requested_ends_on: date
    previous_ends_on: date | None
    ends_on: date | None
    reason: str
    status: requests.Status
    created_at: datetime
    closed_at: datetime | None
    approver_role: Literal["team_lead", "admin"] | None
    is_my_turn: bool
    monthly_limit_krw: int | None
    average_used_krw: int | None
    extra_cost_krw: int | None
    is_high_tier_on: bool
    steps: list[requests.StepOut]


def today() -> date:
    return datetime.now(budgets.KST).date()


def find_requests(*args) -> list[dict]:
    return request_store.find_requests(*args, sql=REQUESTS, today=today())


def to_out(conn: psycopg.Connection, me: temp.CurrentUser, rows: list[dict]) -> list[RequestOut]:
    now = budgets.this_month()
    user_ids = list({row["user_id"] for row in rows})
    own = store.amounts(conn, "user", now, user_ids)
    defaults = store.amounts(conn, "member_default", now, list({row["organization_id"] for row in rows}))
    usages = request_store.user_usages(conn, user_ids, now)
    extras = high_tier_temp.extra_costs(conn, user_ids, now)
    is_on = high_tier_temp.is_high_tier_on(conn)
    steps = request_store.steps(conn, [row["id"] for row in rows])

    def rounded_up(amount):
        return None if amount is None else ceil(amount)

    return [
        RequestOut(
            request_id=row["id"],
            is_my_turn=requests.is_my_turn(me, row),
            monthly_limit_krw=own.get(row["user_id"], defaults.get(row["organization_id"])),
            average_used_krw=rounded_up(usages.get(row["user_id"], {}).get("average_krw")),
            # "기타"는 여러 업무가 섞여 있어 이 업무에 쓴 금액만 알 수 없다
            extra_cost_krw=None if row["custom_work"] else rounded_up(extras.get((row["user_id"], row["work_type_id"]))),
            is_high_tier_on=is_on,
            steps=steps[row["id"]],
            **{key: row[key] for key in RequestOut.model_fields if key in row},
        )
        for row in rows
    ]


def reload(conn: psycopg.Connection, me: temp.CurrentUser, request_id: int) -> RequestOut:
    return to_out(conn, me, find_requests(conn, request_id, None, None, 1))[0]


def check_ends_on(ends_on: date, previous: date | None) -> None:
    if ends_on < today():
        raise BudgetError(422, "invalid_request", "끝나는 날은 오늘이나 그 뒤로 정해 주세요.")
    if previous and ends_on <= previous:
        raise BudgetError(422, "invalid_request", f"이미 {previous.month}월 {previous.day}일까지 승인됐습니다. 그 뒤의 날로 정해 주세요.")
    if ends_on > today() + LONGEST:
        raise BudgetError(422, "invalid_request", "끝나는 날은 1년 안으로 정해 주세요.")


# API


@router.get("", summary="고성능 업무 신청 목록 보기")
def list_requests(
    user_id: UserId,
    status: Annotated[requests.Status | None, Query(description="보내지 않으면 모두")] = None,
    organization_id: Annotated[int | None, Query(description="그 조직에 바로 속한 직원의 신청만")] = None,
) -> list[RequestOut]:
    """본인이 처리할 신청, 새 신청 순서로 최근 200건을 돌려준다. 팀장은 자기 팀의 신청만 본다."""
    with store.connect() as conn:
        me = budgets.login(conn, user_id, "admin", "team_lead")
        if me.role == "team_lead":
            if organization_id not in (None, me.organization_id):
                raise BudgetError(404, "not_found", "조직을 찾을 수 없습니다.")
            organization_id = me.organization_id
        result = to_out(conn, me, find_requests(conn, None, organization_id, status, requests.LIST_LIMIT))
        return sorted(result, key=lambda request: not request.is_my_turn)


@router.post("/{request_id}/approve", summary="고성능 업무 승인하기")
def approve_request(request_id: int, body: Approval, user_id: UserId) -> RequestOut:
    """정한 날까지 그 직원의 그 업무 질문을 고성능 모델이 답한다. 한도는 늘지 않는다."""
    with store.connect() as conn:
        me = budgets.login(conn, user_id, "admin", "team_lead")
        row = requests.find_my_request(conn, me, request_id, find_requests)
        if not high_tier_temp.is_high_tier_on(conn):
            raise BudgetError(409, "no_high_tier_model", "켜져 있는 고성능 모델이 없어 승인할 수 없습니다.")
        check_ends_on(body.ends_on, row["previous_ends_on"])
        request_store.decide_step(conn, row["step_id"], "approved", me.id, body.comment or None)
        conn.execute("UPDATE high_tier_requests SET ends_on = %s WHERE approval_request_id = %s", [body.ends_on, request_id])
        request_store.close(conn, request_id, row["organization_id"], "approved")
        return reload(conn, me, request_id)


@router.post("/{request_id}/reject", summary="고성능 업무 반려하기")
def reject_request(request_id: int, body: requests.Rejection, user_id: UserId) -> RequestOut:
    with store.connect() as conn:
        me = budgets.login(conn, user_id, "admin", "team_lead")
        row = requests.find_my_request(conn, me, request_id, find_requests)
        request_store.decide_step(conn, row["step_id"], "rejected", me.id, body.reason)
        request_store.close(conn, request_id, row["organization_id"], "rejected")
        return reload(conn, me, request_id)
