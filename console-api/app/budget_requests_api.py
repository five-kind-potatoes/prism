"""증액 신청 API. 직원이 낸 한도 증액 신청을 보고 승인하거나 반려한다.

규칙과 응답 설명은 docs/budget-requests.md에 있다.
"""

from datetime import date, datetime, timedelta
from decimal import Decimal
from math import ceil
from typing import Annotated, Literal

import psycopg
from fastapi import APIRouter, Query
from pydantic import BaseModel, ConfigDict, StringConstraints

from app import budget_request_store as request_store
from app import budget_store as store
from app import budget_temp as temp
from app import budgets_api as budgets
from app.budgets_api import BudgetError, Krw, UserId

router = APIRouter(
    prefix="/api/admin/budget-requests",
    tags=["증액 신청"],
    route_class=budgets.BudgetRoute,
    responses={
        status: {"model": budgets.ErrorOut, "description": text}
        for status, text in {**budgets.ERRORS, 404: "없는 신청, 다른 팀의 것", 409: "이미 처리됨, 한도가 부족함"}.items()
    },
)

MAX_LIMIT = 9_999_999_999  # budgets 표에 들어가는 가장 큰 금액
LIST_LIMIT = 200
Status = Literal["pending", "approved", "rejected", "canceled"]
CLOSED = {"approved": "승인된", "rejected": "반려된", "canceled": "취소된"}
Text = Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)]
Reason = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]


class Approval(BaseModel):
    model_config = ConfigDict(extra="forbid")

    approved_amount_krw: Krw
    comment: Text = ""
    is_handover: bool = False  # 팀 한도가 부족하면 AX 관리자에게 넘길지 화면에서 물어본 뒤 true로 보낸다


class Rejection(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reason: Reason


class StepOut(BaseModel):
    approver_role: Literal["team_lead", "admin"]
    status: Literal["pending", "approved", "rejected", "handed_over"]
    decided_by_name: str | None
    comment: str | None
    decided_at: datetime | None


class RequestOut(BaseModel):
    request_id: int
    user_id: int
    user_name: str
    organization_id: int
    organization_name: str
    requested_amount_krw: int
    approved_amount_krw: int | None
    period: Literal["this_month", "permanent"]
    ends_on: date | None
    reason: str
    status: Status
    created_at: datetime
    closed_at: datetime | None
    approver_role: Literal["team_lead", "admin"] | None
    is_my_turn: bool
    monthly_limit_krw: int | None
    used_krw: int
    usage_percent: int | None
    limit_step: Literal[0, 80, 90, 100]
    average_used_krw: int | None
    team_limit_name: str | None
    team_left_krw: int | None
    max_increase_krw: int | None
    steps: list[StepOut]


# 신청 읽기


def as_int(amount: Decimal | None) -> int | None:
    return None if amount is None else int(amount)


def is_my_turn(me: temp.CurrentUser, row: dict) -> bool:
    if row["user_id"] == me.id or row["approver_role"] != me.role:
        return False
    return me.role == "admin" or row["organization_id"] == me.organization_id


def team_left(organizations: dict[int, dict], organization_id: int) -> tuple[dict, int] | None:
    """조직이 이번 달에 더 쓸 수 있는 금액. 한도가 없으면 한도가 있는 가장 가까운 상위 조직을 본다."""
    for id in budgets.path_up(organizations, organization_id):
        if (limit := organizations[id]["monthly_limit_krw"]) is not None:
            return organizations[id], max(int(limit) - ceil(organizations[id]["used_krw"]), 0)
    return None


def max_increase(organizations: dict[int, dict], sums: dict[int, int], organization_id: int, own: int | None, limit: int | None) -> int | None:
    """이번 달에 이 직원의 한도를 얼마까지 늘릴 수 있는지. raise_limit이 거절하는 두 경우를 미리 계산한다."""
    left = team_left(organizations, organization_id)
    if left is None or limit is None:
        return None
    upper = left[0]
    sharing = [id for id in organizations if (found := team_left(organizations, id)) and found[0] is upper]
    others = sum(sums.get(id, 0) for id in sharing) - (own or 0)
    return max(min(left[1], int(upper["monthly_limit_krw"]) - others - limit), 0)


def to_out(conn: psycopg.Connection, me: temp.CurrentUser, rows: list[dict]) -> list[RequestOut]:
    now = budgets.this_month()
    user_ids = list({row["user_id"] for row in rows})
    organizations = store.organization_budgets(conn, now)
    own = store.amounts(conn, "user", now, user_ids)
    defaults = store.amounts(conn, "member_default", now, list(organizations))
    usages = request_store.user_usages(conn, user_ids, now)
    sums = request_store.personal_limit_sums(conn, now)
    steps = request_store.steps(conn, [row["id"] for row in rows])
    result = []
    for row in rows:
        used = usages.get(row["user_id"], {"used_krw": 0, "average_krw": None})
        left = team_left(organizations, row["organization_id"])
        limit = own.get(row["user_id"], defaults.get(row["organization_id"]))
        result.append(
            RequestOut(
                request_id=row["id"],
                is_my_turn=is_my_turn(me, row),
                monthly_limit_krw=limit,
                **budgets.usage(used["used_krw"], limit),
                average_used_krw=None if used["average_krw"] is None else ceil(used["average_krw"]),
                team_limit_name=left and left[0]["name"],
                team_left_krw=left and left[1],
                max_increase_krw=max_increase(
                    organizations, sums, row["organization_id"], as_int(own.get(row["user_id"])), as_int(limit)
                ),
                steps=steps[row["id"]],
                **{key: row[key] for key in RequestOut.model_fields if key in row},
            )
        )
    return result


def find_my_request(conn: psycopg.Connection, me: temp.CurrentUser, request_id: int, find=request_store.find_requests) -> dict:
    """처리할 신청을 잠그고 찾는다. 지금 차례인 사람만 처리할 수 있다."""
    request_store.lock_request(conn, request_id)
    # 다른 팀의 신청은 없는 신청과 똑같이 답한다.
    team = me.organization_id if me.role == "team_lead" else None
    row = next(iter(find(conn, request_id, team, None, 1)), None)
    if row is None:
        raise BudgetError(404, "not_found", "신청을 찾을 수 없습니다.")
    if row["status"] != "pending":
        raise BudgetError(409, "already_closed", f"이미 {CLOSED[row['status']]} 신청입니다.")
    if row["user_id"] == me.id:
        raise BudgetError(403, "permission_denied", "본인의 신청은 처리할 수 없습니다.")
    if not is_my_turn(me, row):
        raise BudgetError(403, "permission_denied", "지금은 다른 사람이 처리할 신청입니다.")
    return row


def reload(conn: psycopg.Connection, me: temp.CurrentUser, request_id: int) -> RequestOut:
    return to_out(conn, me, request_store.find_requests(conn, request_id, None, None, 1))[0]


# 한도 늘리기


def raise_limit(conn: psycopg.Connection, me: temp.CurrentUser, row: dict, amount: int) -> None:
    """직원의 개인 한도를 이번 달부터 늘린다. 팀 한도가 부족하면 오류를 내고 저장하지 않는다."""
    now = budgets.this_month()
    user_id, organization_id = row["user_id"], row["organization_id"]
    organization = budgets.find_organization(conn, organization_id)
    budgets.lock_path(conn, organization_id)

    left = team_left(store.organization_budgets(conn, now), organization_id)
    if left and amount > left[1]:
        message = f"{left[0]['name']}에 남은 한도가 {left[1]:,}원이라 {amount:,}원을 늘릴 수 없습니다."
        raise BudgetError(409, "organization_limit_exceeded", message)

    def own_and_total(month: date) -> tuple[int | None, int | None]:
        """그 달의 개인 한도와, 개인 한도가 없으면 기본 한도를 쓴 실제 한도."""
        own = store.amounts(conn, "user", month, [user_id]).get(user_id)
        default = store.amounts(conn, "member_default", month, [organization_id]).get(organization_id)
        return own, default if own is None else own

    own, total = own_and_total(now)
    if total is None:
        raise BudgetError(409, "no_limit", "한도가 없는 직원이라 늘릴 한도가 없습니다. 먼저 한도를 정해 주세요.")
    later = store.later_user_months(conn, user_id, now)
    limits = {now: total + amount}
    if row["period"] == "permanent":
        # 앞서 승인한 "이번 달만" 증액이 있으면 다음 달에 돌아갈 한도도 함께 늘린다.
        for month in later:
            later_total = own_and_total(month)[1]
            limits[month] = (total if later_total is None else later_total) + amount
    elif not later:
        # 다음 달부터 원래 한도로 돌아간다. 개인 한도가 없던 직원은 비워 두어 기본 한도를 쓰게 한다.
        limits[next_month(now)] = own
    if max(limit for limit in limits.values() if limit is not None) > MAX_LIMIT:
        raise BudgetError(422, "invalid_request", "한도가 너무 큽니다.")
    budgets.add_limits(conn, "user", user_id, limits, me.id, organization)


def next_month(month: date) -> date:
    return (month + timedelta(days=31)).replace(day=1)


# API


@router.get("", summary="증액 신청 목록 보기")
def list_requests(
    user_id: UserId,
    status: Annotated[Status | None, Query(description="보내지 않으면 모두")] = None,
    organization_id: Annotated[int | None, Query(description="그 조직에 바로 속한 직원의 신청만")] = None,
) -> list[RequestOut]:
    """본인 차례인 신청, 새 신청 순서로 최근 200건을 돌려준다. 팀장은 자기 팀의 신청만 본다."""
    with store.connect() as conn:
        me = budgets.login(conn, user_id, "admin", "team_lead")
        if me.role == "team_lead":
            if organization_id not in (None, me.organization_id):
                raise BudgetError(404, "not_found", "조직을 찾을 수 없습니다.")
            organization_id = me.organization_id
        result = to_out(conn, me, request_store.find_requests(conn, None, organization_id, status, LIST_LIMIT))
        return sorted(result, key=lambda request: not request.is_my_turn)


@router.post("/{request_id}/approve", summary="증액 승인하기")
def approve_request(request_id: int, body: Approval, user_id: UserId) -> RequestOut:
    """마지막 단계면 직원 한도가 바로 늘고, 다음 단계가 있으면 다음 승인자 차례가 된다."""
    with store.connect() as conn:
        me = budgets.login(conn, user_id, "admin", "team_lead")
        row = find_my_request(conn, me, request_id)
        amount = body.approved_amount_krw
        highest = int(row["approved_amount_krw"] or row["requested_amount_krw"])
        if amount > highest:
            raise BudgetError(422, "invalid_request", f"승인 금액은 {highest:,}원보다 클 수 없습니다.")

        waiting = [step for step in request_store.steps(conn, [request_id])[request_id] if step["status"] == "pending"]
        is_last = len(waiting) == 1
        if is_last:
            budgets.find_member(conn, me, row["user_id"])  # 저장이 끝날 때까지 소속이 바뀌지 않게 한다
            try:
                with conn.transaction():  # 한도가 부족하면 넣은 한도만 되돌린다
                    raise_limit(conn, me, row, amount)
            except BudgetError as error:
                if error.code != "organization_limit_exceeded":
                    raise
                if me.role == "admin":
                    raise BudgetError(409, error.code, f"{error.message} 예산 배분에서 조직 한도를 먼저 올려 주세요.") from error
                if not body.is_handover:
                    raise BudgetError(409, "handover_required", f"{error.message} AX 관리자에게 넘길까요?") from error
                request_store.decide_step(conn, row["step_id"], "handed_over", me.id, body.comment or None)
                request_store.add_admin_step(conn, request_id)
                return reload(conn, me, request_id)

        request_store.decide_step(conn, row["step_id"], "approved", me.id, body.comment or None)
        ends_on = None
        if is_last:
            if row["period"] == "this_month":
                ends_on = next_month(budgets.this_month()) - timedelta(days=1)
            request_store.close(conn, request_id, row["organization_id"], "approved")
        request_store.set_approved_amount(conn, request_id, amount, ends_on)
        return reload(conn, me, request_id)


@router.post("/{request_id}/reject", summary="증액 반려하기")
def reject_request(request_id: int, body: Rejection, user_id: UserId) -> RequestOut:
    """한 단계에서 반려하면 신청이 끝난다. 한도는 그대로다."""
    with store.connect() as conn:
        me = budgets.login(conn, user_id, "admin", "team_lead")
        row = find_my_request(conn, me, request_id)
        request_store.decide_step(conn, row["step_id"], "rejected", me.id, body.reason)
        request_store.close(conn, request_id, row["organization_id"], "rejected")
        return reload(conn, me, request_id)
