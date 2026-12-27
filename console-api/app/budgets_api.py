"""예산 한도 API. 조직 월 한도, 조직의 기본 한도, 개인 한도를 보고 바꾼다.

규칙과 응답 설명은 docs/budget-limits.md에 있다.
"""

import logging
from collections.abc import Callable
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from math import ceil
from typing import Annotated, Literal

import psycopg
from fastapi import APIRouter, Depends, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from psycopg_pool import PoolTimeout
from pydantic import BaseModel, ConfigDict, Field

from app import budget_store as store
from app import budget_temp as temp

logger = logging.getLogger(__name__)
KST = timezone(timedelta(hours=9))


class BudgetError(Exception):
    def __init__(self, status: int, code: str, message: str):
        self.status, self.code, self.message = status, code, message


class BudgetRoute(APIRoute):
    """이 파일의 API가 내는 오류를 {"error": {"code", "message"}} 모양으로 바꾼다. 다른 API에는 영향이 없다."""

    def get_route_handler(self) -> Callable:
        handle = super().get_route_handler()

        async def handle_with_error(request: Request):
            try:
                return await handle(request)
            except BudgetError as error:
                status, code, message = error.status, error.code, error.message
            except RequestValidationError as error:
                first = error.errors()[0]
                place = ".".join(str(part) for part in first["loc"])
                status, code, message = 422, "invalid_request", f"입력이 올바르지 않습니다: {place}"
            except (PoolTimeout, psycopg.OperationalError):
                logger.exception("한도 API가 DB를 쓰지 못했다")
                status, code, message = 503, "database_unavailable", "잠시 후 다시 시도해 주세요."
            return JSONResponse({"error": {"code": code, "message": message}}, status)

        return handle_with_error


class ErrorDetail(BaseModel):
    code: str
    message: str


class ErrorOut(BaseModel):
    error: ErrorDetail


ERRORS = {
    401: "로그인하지 않음",
    403: "권한이 없음",
    404: "없는 조직이나 직원, 다른 팀의 것",
    409: "합계가 한도를 넘음, 이미 쓴 금액보다 낮춤",
    422: "입력이 올바르지 않음",
    503: "DB를 쓸 수 없음",
}

router = APIRouter(
    prefix="/api/admin/budgets",
    tags=["예산 한도"],
    route_class=BudgetRoute,
    responses={status: {"model": ErrorOut, "description": text} for status, text in ERRORS.items()},
)

Month = Annotated[str, Field(pattern=r"^20[0-9]{2}-(0[1-9]|1[0-2])$", examples=["2026-12"])]
MonthQuery = Annotated[Month | None, Query(description="보내지 않으면 이번 달. 지난달은 볼 수 없다")]
# 표의 칸이 numeric(12,2)라서 정수 10자리까지 들어간다. 원 단위 정수만 받는다.
Krw = Annotated[int, Field(strict=True, gt=0, le=9_999_999_999)]
UserId = Annotated[int | None, Depends(temp.current_user_id)]


class LimitUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    monthly_limit_krw: Krw
    is_confirmed: bool = False  # 이미 쓴 금액보다 낮춰도 되는지 화면에서 물어본 뒤 true로 보낸다


class OrganizationLimitUpdate(LimitUpdate):
    start_month: Month


class ScheduledOut(BaseModel):
    start_month: str
    monthly_limit_krw: int


class OrganizationOut(BaseModel):
    organization_id: int
    parent_id: int | None
    name: str
    monthly_limit_krw: int | None
    start_month: str | None
    used_krw: int
    usage_percent: int | None
    limit_step: Literal[0, 80, 90, 100]
    allocated_krw: int
    unallocated_krw: int | None
    scheduled: list[ScheduledOut]


class OrganizationSummaryOut(BaseModel):
    organization_id: int
    name: str
    monthly_limit_krw: int | None
    member_default_krw: int | None


class UserOut(BaseModel):
    user_id: int
    name: str
    monthly_limit_krw: int | None
    source: Literal["user", "member_default"] | None
    used_krw: int
    usage_percent: int | None
    limit_step: Literal[0, 80, 90, 100]


class OrganizationUsersOut(BaseModel):
    organization: OrganizationSummaryOut
    users: list[UserOut]


# 달 계산


def this_month() -> date:
    return datetime.now(KST).date().replace(day=1)


def to_date(month: str | None) -> date:
    """이번 달이나 앞으로 올 달만 받는다.

    지난달은 그때의 소속으로 계산해야 하는데 소속 기록이 아직 없어서 틀린 금액이 나온다.
    """
    day = date.fromisoformat(f"{month}-01") if month else this_month()
    if day < this_month():
        raise BudgetError(422, "invalid_request", "지난달은 고를 수 없습니다.")
    return day


def to_month(day: date) -> str:
    return day.strftime("%Y-%m")


# 권한과 대상 확인


def login(conn: psycopg.Connection, user_id: int | None, *roles: str) -> temp.CurrentUser:
    user = temp.find_user(conn, user_id) if user_id is not None else None
    if user is None:
        raise BudgetError(401, "login_required", "로그인이 필요합니다.")
    if user.role not in roles:
        raise BudgetError(403, "permission_denied", "이 작업을 할 권한이 없습니다.")
    return user


def find_organization(conn: psycopg.Connection, organization_id: int) -> dict:
    organization = store.organizations(conn).get(organization_id)
    if organization is None:
        raise BudgetError(404, "not_found", "조직을 찾을 수 없습니다.")
    return organization


def find_member(conn: psycopg.Connection, me: temp.CurrentUser, user_id: int) -> dict:
    """한도를 바꿀 직원을 찾는다. 팀장은 자기 팀의 다른 직원만 바꿀 수 있다."""
    # FOR SHARE: 저장이 끝날 때까지 이 직원의 소속이 바뀌지 않게 한다.
    member = conn.execute(
        "SELECT id, organization_id, name FROM users WHERE id = %s FOR SHARE", [user_id]
    ).fetchone()
    # 다른 팀 직원은 없는 직원과 똑같이 답해서 있는지 없는지 알리지 않는다.
    if member is None or (me.role == "team_lead" and member["organization_id"] != me.organization_id):
        raise BudgetError(404, "not_found", "직원을 찾을 수 없습니다.")
    if me.role == "team_lead" and member["id"] == me.id:
        raise BudgetError(403, "permission_denied", "본인의 한도는 바꿀 수 없습니다.")
    return member


# 저장하기 전 검사


def path_up(organizations: dict[int, dict], id: int | None) -> list[int]:
    """자기 자신부터 맨 위 조직까지의 번호."""
    path = []
    while id is not None:
        path.append(id)
        id = organizations[id]["parent_id"]
    return path


def allocated(organizations: dict[int, dict], limits: dict[int, Decimal]) -> dict[int, Decimal | int]:
    """조직마다 아래에 나눠 준 금액.

    가운데 조직에 한도가 없으면 그 아래 조직의 한도를 위로 올려 더한다. 한도가 있는 조직을 만나면 멈춘다.
    """
    result = dict.fromkeys(organizations, 0)
    for id, limit in limits.items():
        for upper in path_up(organizations, id)[1:]:
            result[upper] += limit
            if upper in limits:
                break
    return result


def find_overs(conn: psycopg.Connection, organization: dict, first_month: date) -> dict[tuple, tuple]:
    """합계가 한도를 넘은 곳을 모두 찾아 (넘은 금액, 오류)로 돌려준다.

    조직에 한도가 없으면 한도가 있는 가장 가까운 상위 조직과 비교한다.
    예약된 한도 때문에 나중 달에만 넘을 수도 있어서, 한도가 바뀌는 달을 모두 본다.
    """
    organizations = store.organizations(conn)
    path = path_up(organizations, organization["id"])
    overs = {}
    for month in sorted({first_month} | store.later_months(conn, first_month)):
        when = "" if month == this_month() else f"{month.year}년 {month.month}월에 "
        limits = store.amounts(conn, "organization", month, list(organizations))
        given = allocated(organizations, limits)

        def nearest(path: list[int]) -> int | None:
            return next((id for id in path if id in limits), None)

        # 이 조직의 한도를 바꾸면 위쪽의 합과 이 조직 아래의 합이 함께 달라진다.
        for upper in {nearest(path[1:]), nearest(path)} - {None}:
            over = given[upper] - limits[upper]
            if over > 0:
                message = f"{when}하위 조직 한도의 합이 {organizations[upper]['name']} 한도보다 {over:,.0f}원 많습니다."
                overs[month, "children", upper] = over, BudgetError(409, "parent_limit_exceeded", message)

            # upper의 한도를 함께 쓰는 조직: upper와, 그 아래에서 한도가 없는 조직
            sharing = [id for id in organizations if nearest(path_up(organizations, id)) == upper]
            members = store.member_ids(conn, sharing)
            total = sum(store.amounts(conn, "user", month, members).values())
            default = max(store.amounts(conn, "member_default", month, sharing).values(), default=0)
            for label, amount in (("개인 한도의 합이", total), ("기본 한도가", default)):
                over = amount - limits[upper]
                if over > 0:
                    message = f"{when}{label} {organizations[upper]['name']} 한도보다 {over:,.0f}원 많습니다."
                    overs[month, label, upper] = over, BudgetError(409, "organization_limit_exceeded", message)
    return overs


def lock_path(conn: psycopg.Connection, organization_id: int) -> None:
    """합계를 비교할 수 있는 상위 조직까지 모두 잠근다."""
    store.lock_organizations(conn, path_up(store.organizations(conn), organization_id))


def add_limits(
    conn: psycopg.Connection, budget_type: str, target_id: int, limits: dict[date, int | None], me: int, organization: dict
) -> None:
    """시작 달마다 한도를 저장한다. 합계가 한도를 새로 넘거나 더 많이 넘게 되면 오류를 내고, 넣은 줄은 되돌려진다.

    인사이동으로 이미 넘어 있을 수 있다. 그때 넘은 금액을 줄이는 변경은 받아야 하므로 저장 전과 비교한다.
    """
    before = find_overs(conn, organization, min(limits))
    for start, limit in limits.items():
        store.add(conn, budget_type, target_id, limit, start, me)
    for key, (over, error) in find_overs(conn, organization, min(limits)).items():
        if key not in before or over > before[key][0]:
            raise error


def check_used(used: int, limit: int | None, before: int | None, is_confirmed: bool) -> None:
    """한도를 이미 쓴 금액보다 낮출 때 한 번 더 묻는다. before는 바꾸기 전 한도다."""
    is_lowered = limit is not None and (before is None or limit < before)
    if is_lowered and used > limit and not is_confirmed:
        raise BudgetError(
            409, "confirmation_required", f"이미 {used:,}원을 썼습니다. 저장하면 바로 막힙니다. 계속할까요?"
        )


# 응답 만들기


def usage(used: Decimal | int, limit: Decimal | None) -> dict:
    percent = None if limit is None else int(used * 100 / limit)
    step = next((step for step in (100, 90, 80) if percent is not None and percent >= step), 0)
    # 원 아래는 올린다. 버리면 80,000.75원을 쓴 사람의 한도를 80,000원으로 낮출 때 묻지 않게 된다.
    return {"used_krw": ceil(used), "usage_percent": percent, "limit_step": step}


def organization_list(conn: psycopg.Connection, month: date) -> list[OrganizationOut]:
    rows = store.organization_budgets(conn, month)
    given = allocated(rows, {id: r["monthly_limit_krw"] for id, r in rows.items() if r["monthly_limit_krw"] is not None})
    return [
        OrganizationOut(
            organization_id=id,
            parent_id=row["parent_id"],
            name=row["name"],
            monthly_limit_krw=row["monthly_limit_krw"],
            start_month=row["start_month"] and to_month(row["start_month"]),
            allocated_krw=given[id],
            unallocated_krw=None if row["monthly_limit_krw"] is None else row["monthly_limit_krw"] - given[id],
            scheduled=row["scheduled"],
            **usage(row["used_krw"], row["monthly_limit_krw"]),
        )
        for id, row in rows.items()
    ]


def organization_users(conn: psycopg.Connection, organization_id: int, month: date) -> OrganizationUsersOut:
    rows = store.user_budgets(conn, organization_id, month)
    if not rows:
        raise BudgetError(404, "not_found", "조직을 찾을 수 없습니다.")
    default = rows[0]["member_default_krw"]
    users = []
    for row in rows:
        if row["user_id"] is None:
            continue  # 직원이 없는 조직
        own = row["own_limit_krw"]
        limit = default if own is None else own
        users.append(
            UserOut(
                user_id=row["user_id"],
                name=row["user_name"],
                monthly_limit_krw=limit,
                source="user" if own is not None else "member_default" if default is not None else None,
                **usage(row["used_krw"], limit),
            )
        )
    organization = OrganizationSummaryOut(
        organization_id=organization_id,
        name=rows[0]["organization_name"],
        monthly_limit_krw=rows[0]["organization_limit_krw"],
        member_default_krw=default,
    )
    return OrganizationUsersOut(organization=organization, users=users)


# API


@router.get("/organizations", summary="조직별 한도 목록 보기")
def list_organizations(user_id: UserId, month: MonthQuery = None) -> list[OrganizationOut]:
    with store.connect() as conn:
        login(conn, user_id, "admin")
        return organization_list(conn, to_date(month))


@router.put("/organizations/{organization_id}", summary="조직 월 한도 정하기")
def set_organization_limit(organization_id: int, body: OrganizationLimitUpdate, user_id: UserId) -> OrganizationOut:
    """다음 달부터 적용할 한도를 미리 넣을 수도 있다. 응답은 이번 달 기준이고, 미리 넣은 한도는 scheduled에 나온다."""
    start, now = to_date(body.start_month), this_month()
    with store.connect() as conn:
        me = login(conn, user_id, "admin")
        organization = find_organization(conn, organization_id)
        lock_path(conn, organization_id)
        before = store.amounts(conn, "organization", now, [organization_id]).get(organization_id)
        add_limits(conn, "organization", organization_id, {start: body.monthly_limit_krw}, me.id, organization)
        result = next(o for o in organization_list(conn, now) if o.organization_id == organization_id)
        if start == now:
            check_used(result.used_krw, body.monthly_limit_krw, before, body.is_confirmed)
        return result


@router.put("/organizations/{organization_id}/member-default", summary="조직의 기본 한도 정하기")
def set_member_default(organization_id: int, body: LimitUpdate, user_id: UserId) -> OrganizationSummaryOut:
    """개인 한도가 없는 직원에게 이번 달부터 적용한다."""
    now = this_month()
    with store.connect() as conn:
        me = login(conn, user_id, "admin")
        organization = find_organization(conn, organization_id)
        lock_path(conn, organization_id)
        before = store.amounts(conn, "member_default", now, [organization_id]).get(organization_id)
        add_limits(conn, "member_default", organization_id, {now: body.monthly_limit_krw}, me.id, organization)
        result = organization_users(conn, organization_id, now)
        most_used = max((u.used_krw for u in result.users if u.source == "member_default"), default=0)
        check_used(most_used, body.monthly_limit_krw, before, body.is_confirmed)
        return result.organization


@router.get("/users", summary="한 조직의 직원별 한도 보기")
def list_users(organization_id: int, user_id: UserId, month: MonthQuery = None) -> OrganizationUsersOut:
    with store.connect() as conn:
        me = login(conn, user_id, "admin", "team_lead")
        if me.role == "team_lead" and organization_id != me.organization_id:
            raise BudgetError(404, "not_found", "조직을 찾을 수 없습니다.")
        return organization_users(conn, organization_id, to_date(month))


def change_user_limit(user_id: int | None, target_id: int, limit: int | None, is_confirmed: bool) -> UserOut:
    now = this_month()
    with store.connect() as conn:
        me = login(conn, user_id, "admin", "team_lead")
        member = find_member(conn, me, target_id)
        organization = find_organization(conn, member["organization_id"])
        lock_path(conn, organization["id"])

        def find() -> UserOut:
            return next(u for u in organization_users(conn, organization["id"], now).users if u.user_id == target_id)

        before = find()
        if limit is None and before.source != "user":
            return before  # 지울 개인 한도가 없다
        # "이번 달만" 증액이 다음 달에 되돌릴 한도도 새 값으로 바꾼다. 그대로 두면 다음 달에 옛 한도로 돌아간다.
        months = [now, *store.later_user_months(conn, target_id, now)]
        add_limits(conn, "user", target_id, dict.fromkeys(months, limit), me.id, organization)
        result = find()
        check_used(result.used_krw, result.monthly_limit_krw, before.monthly_limit_krw, is_confirmed)
        return result


@router.put("/users/{target_id}", summary="개인 한도 정하기")
def set_user_limit(target_id: int, body: LimitUpdate, user_id: UserId) -> UserOut:
    return change_user_limit(user_id, target_id, body.monthly_limit_krw, body.is_confirmed)


@router.delete("/users/{target_id}", summary="개인 한도를 지우고 기본 한도로 되돌리기")
def reset_user_limit(target_id: int, user_id: UserId, is_confirmed: bool = False) -> UserOut:
    return change_user_limit(user_id, target_id, None, is_confirmed)
