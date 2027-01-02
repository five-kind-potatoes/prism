"""직원이 자기 한도를 올려 달라고 신청하고, 고른 결재자들이 차례로 처리한다.

결재가 모두 끝나면 그 팀의 예산을 바꿀 수 있는 사람(예산 담당자)이 승인해야 한도가 오른다.
한도가 없던 직원은 승인한 금액이 새 월 한도가 된다.

팀, 본부, 회사의 예산은 재무 시스템에서 정하므로 신청할 수 없다. 승인해도 팀 예산은
그대로여서, 팀 예산이 끝나면 한도가 남아도 막힌다.
"""

from datetime import datetime
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, Response
from psycopg import Connection, errors
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from app.approval_path import (
    AskedPath,
    MyPart,
    Step,
    StepTable,
    Title,
    check_turn,
    is_solo,
    my_part,
    needs_path,
)
from app.auth import (
    AllowedTeams,
    App,
    find_session,
    refuse_other_site,
    require_admin,
)
from app.db import connect
from app.employee_limits import SELECT as EMPLOYEE_USAGE
from app.teams import TeamId

# 직원이 쓰는 주소. 로그인한 본인의 것만 다룬다
my_router = APIRouter(prefix="/auth/me/budget-requests", tags=["예산 신청"])
router = APIRouter(dependencies=[Depends(require_admin)], tags=["예산 신청"])

STEPS = StepTable("budget_request_steps", "request_id", "r")
MAX_LIMIT = 1_000_000  # 콘솔에서 직접 정할 수 있는 한도와 같다
RequestId = Annotated[int, Path(ge=1, le=2**63 - 1)]
Amount = Annotated[Decimal, Field(gt=0, le=MAX_LIMIT, decimal_places=2)]
Text = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, min_length=1, max_length=500, pattern=r"^[^\x00]+$"
    ),
]
Status = Literal["pending", "approved", "rejected", "canceled"]


class NewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    amount_usd: Amount  # 지금 한도에 더할 금액. 한도가 없으면 새 한도
    path: AskedPath = []
    title: Title
    reason: Text


class Approval(BaseModel):
    model_config = ConfigDict(extra="forbid")

    approved_usd: Amount  # 신청한 금액보다 줄일 수 있다
    # 승인하는 사람이 화면에서 본 지금 한도. 그사이 바뀌었으면 승인하지 않는다
    seen_limit_usd: Decimal | None  # 한도가 없으면 null


class Rejection(BaseModel):
    model_config = ConfigDict(extra="forbid")

    comment: Text


class MyRequest(BaseModel):
    id: int
    amount_usd: Decimal
    title: str | None  # 제목을 받기 전에 낸 신청이면 비어 있다
    reason: str
    status: Status
    # pending은 결재 중, review는 결재가 끝나 예산 담당자를 기다리는 것
    state: Literal["pending", "review", "approved", "rejected", "canceled"]
    steps: list[Step]
    is_solo: bool  # 1인 결재. 신청한 직원이 혼자 결재까지 했다
    approved_usd: Decimal | None
    limit_usd: Decimal | None  # 승인해서 바뀐 한도
    comment: str | None  # 반려한 이유
    decided_by: str | None  # 처리한 예산 담당자. 결재자가 반려했으면 비어 있다
    created_at: datetime
    closed_at: datetime | None


class BudgetRequest(MyRequest):
    account_id: int
    employee_no: str
    name: str
    team_id: int  # 기다리는 신청은 직원의 지금 팀, 끝난 신청은 끝났을 때의 팀
    team: str


class Received(BudgetRequest, MyPart):
    """내가 결재하는 신청"""

    # 신청한 직원의 지금 한도와 이번 달 사용액. 내 차례일 때만 보낸다
    # 그사이 계정이 중지됐거나 팀에서 빠졌으면 used_usd가 비어 있다
    now_limit_usd: Decimal | None = None
    used_usd: Decimal | None = None


MY_COLUMNS = SQL(
    """
    r.id, r.account_id, r.amount_usd, r.title, r.reason, r.status, r.approved_usd,
    r.limit_usd, r.comment, r.decided_by, r.created_at, r.closed_at,
    CASE WHEN {} THEN 'review' ELSE r.status END AS state, {} AS steps
    """
).format(STEPS.is_reviewing, STEPS.as_json)

# 팀을 옮긴 직원의 신청은 새 팀을 맡은 사람이 처리한다
SELECT = SQL(
    """
    SELECT {}, a.employee_no, a.name, t.id AS team_id, t.name AS team
    FROM budget_requests r JOIN login_accounts a ON a.id = r.account_id
    JOIN teams t ON t.id = CASE WHEN r.status = 'pending'
        THEN COALESCE(a.team_id, r.team_id) ELSE r.team_id END
    """
).format(MY_COLUMNS)


def my_account(app: App, request: Request, response: Response) -> int:
    response.headers["Cache-Control"] = "no-store"
    actor = find_session(request, app, needs_role=False)
    if actor is None:
        raise HTTPException(401, "로그인이 필요합니다")
    if request.method != "GET":
        refuse_other_site(request)
    return actor.account_id


MyAccount = Annotated[int, Depends(my_account)]


def lock_limit(cur, account_id: int) -> dict | None:
    """직원의 줄을 잠그고 지금 한도를 읽는다. 팀이 없거나 중지된 직원이면 None이다."""
    cur.execute("SELECT 1 FROM login_accounts WHERE id = %s FOR UPDATE", (account_id,))
    cur.execute(EMPLOYEE_USAGE, {"id": account_id, "teams": None})
    return cur.fetchone()


def add_solo(row: dict) -> dict:
    return {**row, "is_solo": is_solo(row["steps"], row["account_id"])}


def read_mine(cur, rest: SQL, values: dict) -> list[MyRequest]:
    """rest는 WHERE부터 적는다."""
    cur.execute(
        SQL("SELECT {} FROM budget_requests r {}").format(MY_COLUMNS, rest), values
    )
    return [MyRequest(**add_solo(row)) for row in cur]


@my_router.get("", summary="내 예산 신청")
def list_mine(
    account_id: MyAccount, limit: Annotated[int, Query(ge=1, le=200)] = 5
) -> list[MyRequest]:
    """최근 것부터"""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        return read_mine(
            cur,
            SQL("WHERE r.account_id = %(id)s ORDER BY r.id DESC LIMIT %(limit)s"),
            {"id": account_id, "limit": limit},
        )


@my_router.post("", status_code=201, summary="내 한도 올려 달라고 신청")
def create(body: NewRequest, account_id: MyAccount) -> MyRequest:
    """본인의 한도만 신청할 수 있다. 처리를 기다리는 신청은 한 사람에 하나다.

    한도가 없는 직원도 신청할 수 있고, 승인한 금액이 새 월 한도가 된다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        person = lock_limit(cur, account_id)
        if person is None:
            raise HTTPException(409, "소속 팀이 없어 신청할 수 없습니다")
        if (person["limit_usd"] or 0) + body.amount_usd > MAX_LIMIT:
            raise HTTPException(422, "신청할 수 있는 금액을 넘었습니다")
        try:
            cur.execute(
                "INSERT INTO budget_requests"
                " (account_id, team_id, amount_usd, title, reason)"
                " VALUES (%s, %s, %s, %s, %s) RETURNING id",
                (
                    account_id,
                    person["team_id"],
                    body.amount_usd,
                    body.title,
                    body.reason,
                ),
            )
        except errors.UniqueViolation as error:
            raise HTTPException(409, "이미 처리를 기다리는 신청이 있습니다") from error
        number = cur.fetchone()["id"]
        if needs_path(conn, "budget", body.path):
            STEPS.save(conn, number, body.path, account_id)
        [made] = read_mine(cur, SQL("WHERE r.id = %(id)s"), {"id": number})
        return made


@my_router.delete("/{request_id}", status_code=204, summary="내 예산 신청 취소")
def cancel(request_id: RequestId, account_id: MyAccount) -> None:
    with connect() as conn:
        done = conn.execute(
            "UPDATE budget_requests SET status = 'canceled', closed_at = now()"
            " WHERE id = %s AND account_id = %s AND status = 'pending'",
            (request_id, account_id),
        )
        if done.rowcount == 0:
            raise HTTPException(409, "이미 처리된 신청입니다")


def received(cur, row: dict, account_id: int) -> Received:
    mine = my_part(row["steps"], account_id)
    person = {}
    if mine["is_my_turn"]:
        cur.execute(EMPLOYEE_USAGE, {"id": row["account_id"], "teams": None})
        person = cur.fetchone() or {}
    return Received(
        **add_solo(row),
        **mine,
        now_limit_usd=person.get("limit_usd"),
        used_usd=person.get("used_usd"),
    )


@my_router.get("/received", summary="받은 예산 신청 결재")
def list_received(account_id: MyAccount) -> list[Received]:
    """내가 처리할 것과 처리한 것. 앞사람을 기다리는 것은 차례가 와야 보인다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(SQL("{} {}").format(SELECT, STEPS.received), {"id": account_id})
        return [received(cur, row, account_id) for row in cur.fetchall()]


def finish_turn(
    conn: Connection, request_id: int, account_id: int, comment: str | None = None
) -> Received:
    """내 차례인 결재를 승인한다. comment를 주면 그 이유로 반려한다."""
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT 1 FROM budget_requests WHERE id = %s FOR UPDATE", (request_id,)
        )
        query = SQL("{} WHERE r.id = %s").format(SELECT)
        check_turn(cur.execute(query, (request_id,)).fetchone(), account_id)
        status = "approved" if comment is None else "rejected"
        STEPS.finish(conn, request_id, account_id, status)
        if comment is not None:
            cur.execute(
                "UPDATE budget_requests SET status = 'rejected', closed_at = now(),"
                " comment = %s WHERE id = %s",
                (comment, request_id),
            )
        row = cur.execute(query, (request_id,)).fetchone()
        return received(cur, row, account_id)


@my_router.post("/received/{request_id}/approve", summary="예산 신청 결재 승인")
def approve_turn(request_id: RequestId, account_id: MyAccount) -> Received:
    """다음 결재자에게 넘긴다. 마지막 결재자가 승인하면 예산 담당자에게 넘어간다."""
    with connect() as conn:
        return finish_turn(conn, request_id, account_id)


@my_router.post("/received/{request_id}/reject", summary="예산 신청 결재 반려")
def reject_turn(
    request_id: RequestId, body: Rejection, account_id: MyAccount
) -> Received:
    """남은 결재자에게 넘기지 않고 끝낸다. 이유는 신청한 직원에게 보인다."""
    with connect() as conn:
        return finish_turn(conn, request_id, account_id, body.comment)


@router.get("/budget-requests", summary="예산 신청 목록")
def list_requests(
    teams: AllowedTeams,
    status: Status | None = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 200,
) -> list[BudgetRequest]:
    """최근 것부터. 맡은 조직의 신청만 보낸다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
                {}
                WHERE (%(teams)s::bigint[] IS NULL OR t.id = ANY(%(teams)s))
                  AND (%(status)s::text IS NULL OR r.status = %(status)s)
                ORDER BY r.id DESC LIMIT %(limit)s
                """
            ).format(SELECT),
            {"teams": teams, "status": status, "limit": limit},
        )
        return [BudgetRequest(**add_solo(row)) for row in cur]


def lock_pending(cur, team_id: int, request_id: int) -> dict:
    """예산 담당자가 처리할 신청을 잠그고 결재가 끝났는지 확인한다.

    두 사람이 동시에 눌러도 한 번만 처리된다.
    """
    cur.execute("SELECT 1 FROM budget_requests WHERE id = %s FOR UPDATE", (request_id,))
    cur.execute(
        SQL("{} WHERE r.id = %s AND t.id = %s").format(SELECT),
        (request_id, team_id),
    )
    row = cur.fetchone()
    if row is None:
        raise HTTPException(404, "이 팀에서 신청을 찾을 수 없습니다")
    if row["status"] != "pending":
        raise HTTPException(409, "이미 처리된 신청입니다")
    if row["state"] != "review":
        raise HTTPException(409, "아직 결재 중인 신청입니다")
    return row


def read(cur, request_id: int) -> BudgetRequest:
    cur.execute(SQL("{} WHERE r.id = %s").format(SELECT), (request_id,))
    return BudgetRequest(**add_solo(cur.fetchone()))


@router.post(
    "/teams/{team_id}/budget-requests/{request_id}/approve", summary="예산 신청 승인"
)
def approve(
    team_id: TeamId, request_id: RequestId, body: Approval, request: Request
) -> BudgetRequest:
    """결재가 끝난 신청대로 직원의 한도를 올린다. 다음 요청부터 바로 적용되고, 다음 달에도 이어진다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        found = lock_pending(cur, team_id, request_id)
        if body.approved_usd > found["amount_usd"]:
            raise HTTPException(422, "신청한 금액보다 많이 승인할 수 없습니다")
        person = lock_limit(cur, found["account_id"])
        if person is None or person["team_id"] != team_id:
            raise HTTPException(409, "이 팀에서 쓰고 있는 직원이 아닙니다")
        if person["limit_usd"] != body.seen_limit_usd:
            raise HTTPException(
                409, "그사이 직원의 한도가 바뀌었습니다. 다시 확인해 주세요"
            )
        limit = (person["limit_usd"] or 0) + body.approved_usd
        if limit > MAX_LIMIT:
            raise HTTPException(422, "정할 수 있는 한도를 넘었습니다")
        cur.execute(
            "UPDATE login_accounts SET monthly_limit_usd = %s WHERE id = %s",
            (limit, found["account_id"]),
        )
        cur.execute(
            """
            UPDATE budget_requests SET status = 'approved', closed_at = now(),
                approved_usd = %s, limit_usd = %s, decided_by = %s, team_id = %s
            WHERE id = %s
            """,
            (
                body.approved_usd,
                limit,
                request.state.actor.name,
                team_id,
                request_id,
            ),
        )
        return read(cur, request_id)


@router.post(
    "/teams/{team_id}/budget-requests/{request_id}/reject", summary="예산 신청 반려"
)
def reject(
    team_id: TeamId, request_id: RequestId, body: Rejection, request: Request
) -> BudgetRequest:
    """한도는 그대로 두고 끝낸다. 이유는 직원에게 보인다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        lock_pending(cur, team_id, request_id)
        cur.execute(
            """
            UPDATE budget_requests SET status = 'rejected', closed_at = now(),
                comment = %s, decided_by = %s, team_id = %s
            WHERE id = %s
            """,
            (body.comment, request.state.actor.name, team_id, request_id),
        )
        return read(cur, request_id)
