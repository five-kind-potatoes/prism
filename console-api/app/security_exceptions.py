"""직원이 가드레일의 검사 대상 하나를 며칠만 풀어 달라고 신청하고, 보안 관리자가 처리한다.

지금은 신청과 승인을 저장하기만 한다. 게이트웨이의 검사에는 아직 적용되지 않는다.
마지막 날이 지나면 예외는 저절로 끝난다.
"""

from datetime import date, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request
from psycopg import Connection, errors
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import BaseModel, ConfigDict, Field

from app import gateway
from app.auth import require_admin
from app.budget_requests import MyAccount, Status, Text
from app.db import connect
from app.guardrails import NEED_PII
from app.security import SERIOUS_CHECKS

# 직원이 쓰는 주소. 로그인한 본인의 것만 다룬다
my_router = APIRouter(prefix="/auth/me/security-exceptions", tags=["보안 예외 신청"])
router = APIRouter(
    prefix="/security-exceptions",
    dependencies=[Depends(require_admin)],
    tags=["보안 예외 신청"],
)

# 새어 나가면 피해가 커서 신청할 수 없는 대상. 직접 만든 대상은 카테고리로 가린다
NEVER_BUILT_IN = sorted(SERIOUS_CHECKS)
NEVER_CATEGORY = ["고유식별정보", "인증정보"]

ExceptionId = Annotated[int, Path(ge=1, lt=2**63)]
Days = Annotated[int, Field(ge=1, le=30)]


class NewException(BaseModel):
    model_config = ConfigDict(extra="forbid")

    item_id: Annotated[int, Field(ge=1, lt=2**63)]
    days: Days
    reason: Text


class Approval(BaseModel):
    model_config = ConfigDict(extra="forbid")

    days: Days  # 신청한 날수보다 줄일 수 있다


class Rejection(BaseModel):
    model_config = ConfigDict(extra="forbid")

    comment: Text


class MyException(BaseModel):
    id: int
    item: str
    days: int
    reason: str
    status: Status
    state: Literal["pending", "active", "ended", "rejected", "canceled"]
    through: date | None  # 허용하는 마지막 날
    comment: str | None  # 반려한 이유
    decided_by: str | None
    created_at: datetime
    closed_at: datetime | None
    stopped_at: datetime | None
    stopped_by: str | None


class SecurityException(MyException):
    account_id: int
    employee_no: str
    name: str
    team: str | None
    is_requestable: bool  # 그사이 대상을 지웠거나 위험한 대상으로 바꿨으면 거짓이다


class Requestable(BaseModel):
    id: int
    name: str


class MyExceptions(BaseModel):
    items: list[Requestable]  # 신청할 수 있는 검사 대상
    requests: list[MyException]  # 최근 것부터


TODAY = SQL("(now() AT TIME ZONE 'Asia/Seoul')::date")
# 지금 적용 중인 예외의 조건. 게이트웨이에 연결할 때도 같은 조건을 쓴다
ACTIVE = SQL(
    "(e.status = 'approved' AND e.stopped_at IS NULL AND e.item_id IS NOT NULL"
    " AND e.through >= {})"
).format(TODAY)
MY_COLUMNS = SQL(
    """
    e.id, e.item, e.days, e.reason, e.status, e.through, e.comment, e.decided_by,
    e.created_at, e.closed_at, e.stopped_at, e.stopped_by,
    CASE WHEN e.status <> 'approved' THEN e.status
         WHEN {} THEN 'active' ELSE 'ended' END AS state
    """
).format(ACTIVE)


def requestable(conn: Connection) -> dict[int, str]:
    """신청할 수 있는 검사 대상. 지금 막거나 가리는 것 가운데 위험하지 않은 것만 준다."""
    off = [] if gateway.PII_URL else list(NEED_PII)
    return dict(
        conn.execute(
            """
            SELECT id, name FROM guardrail_items i
            WHERE method <> 'ai' AND category <> ALL(%s)
              AND (built_in IS NULL OR built_in <> ALL(%s))
              AND EXISTS (SELECT 1 FROM guardrail_members
                          WHERE item_id = i.id AND action IN ('block', 'mask'))
            ORDER BY name
            """,
            (NEVER_CATEGORY, NEVER_BUILT_IN + off),
        ).fetchall()
    )


@my_router.get("", summary="내 보안 예외 신청")
def list_mine(account_id: MyAccount) -> MyExceptions:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 기다리거나 적용 중인 것은 오래됐어도 빠뜨리지 않는다
        cur.execute(
            SQL(
                "SELECT {} FROM security_exceptions e WHERE e.account_id = %s"
                " ORDER BY (e.status = 'pending' OR {}) DESC, e.id DESC LIMIT 20"
            ).format(MY_COLUMNS, ACTIVE),
            (account_id,),
        )
        return MyExceptions(
            requests=[MyException(**row) for row in cur],
            items=[Requestable(id=i, name=n) for i, n in requestable(conn).items()],
        )


@my_router.post("", status_code=201, summary="보안 예외 신청")
def create(body: NewException, account_id: MyAccount) -> MyException:
    """같은 대상으로 기다리는 신청이나 적용 중인 예외가 있으면 받지 않는다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        name = requestable(conn).get(body.item_id)
        if name is None:
            raise HTTPException(409, "예외를 신청할 수 없는 검사 대상입니다")
        cur.execute(
            SQL(
                "SELECT 1 FROM security_exceptions e"
                " WHERE e.account_id = %s AND e.item_id = %s AND {}"
            ).format(ACTIVE),
            (account_id, body.item_id),
        )
        if cur.fetchone():
            raise HTTPException(409, "이미 예외가 적용 중인 검사 대상입니다")
        try:
            cur.execute(
                SQL(
                    "INSERT INTO security_exceptions AS e"
                    " (account_id, item_id, item, days, reason)"
                    " VALUES (%s, %s, %s, %s, %s) RETURNING {}"
                ).format(MY_COLUMNS),
                (account_id, body.item_id, name, body.days, body.reason),
            )
        except errors.UniqueViolation as error:
            raise HTTPException(409, "이미 처리를 기다리는 신청이 있습니다") from error
        return MyException(**cur.fetchone())


@my_router.delete("/{exception_id}", status_code=204, summary="보안 예외 신청 취소")
def cancel(exception_id: ExceptionId, account_id: MyAccount) -> None:
    with connect() as conn:
        done = conn.execute(
            "UPDATE security_exceptions SET status = 'canceled', closed_at = now()"
            " WHERE id = %s AND account_id = %s AND status = 'pending'",
            (exception_id, account_id),
        )
        if done.rowcount == 0:
            raise HTTPException(409, "이미 처리된 신청입니다")


def read(conn: Connection, where: SQL, values: dict) -> list[SecurityException]:
    allowed = requestable(conn)
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
                SELECT {}, e.item_id, a.id AS account_id, a.employee_no, a.name,
                       t.name AS team
                FROM security_exceptions e JOIN login_accounts a ON a.id = e.account_id
                LEFT JOIN teams t ON t.id = a.team_id
                WHERE {} ORDER BY e.id DESC LIMIT 200
                """
            ).format(MY_COLUMNS, where),
            values,
        )
        return [
            SecurityException(**row, is_requestable=row["item_id"] in allowed)
            for row in cur
        ]


@router.get("", summary="보안 예외 신청 목록")
def list_exceptions(
    status: Annotated[Status | None, Query()] = None,
) -> list[SecurityException]:
    """최근 것부터 200건."""
    with connect() as conn:
        return read(
            conn,
            SQL("(%(status)s::text IS NULL OR e.status = %(status)s)"),
            {"status": status},
        )


def lock_pending(conn: Connection, exception_id: int) -> SecurityException:
    """처리할 신청을 잠근다. 두 사람이 동시에 눌러도 한 번만 처리된다."""
    conn.execute(
        "SELECT 1 FROM security_exceptions WHERE id = %s FOR UPDATE", (exception_id,)
    )
    found = read_one(conn, exception_id)
    if found.status != "pending":
        raise HTTPException(409, "이미 처리된 신청입니다")
    return found


def read_one(conn: Connection, exception_id: int) -> SecurityException:
    found = read(conn, SQL("e.id = %(id)s"), {"id": exception_id})
    if not found:
        raise HTTPException(404, "신청을 찾을 수 없습니다")
    return found[0]


@router.post("/{exception_id}/approve", summary="보안 예외 승인")
def approve(
    exception_id: ExceptionId, body: Approval, request: Request
) -> SecurityException:
    """그 직원의 다음 질문부터 바로 적용된다. 승인한 날도 하루로 센다."""
    with connect() as conn:
        found = lock_pending(conn, exception_id)
        if not found.is_requestable:
            raise HTTPException(409, "지금은 예외를 줄 수 없는 검사 대상입니다")
        if body.days > found.days:
            raise HTTPException(422, "신청한 기간보다 길게 승인할 수 없습니다")
        conn.execute(
            SQL(
                """
                UPDATE security_exceptions SET status = 'approved', closed_at = now(),
                    through = {} + %s::int - 1, decided_by = %s
                WHERE id = %s
                """
            ).format(TODAY),
            (body.days, request.state.actor.name, exception_id),
        )
        return read_one(conn, exception_id)


@router.post("/{exception_id}/reject", summary="보안 예외 반려")
def reject(
    exception_id: ExceptionId, body: Rejection, request: Request
) -> SecurityException:
    """이유는 직원에게 보인다."""
    with connect() as conn:
        lock_pending(conn, exception_id)
        conn.execute(
            """
            UPDATE security_exceptions SET status = 'rejected', closed_at = now(),
                comment = %s, decided_by = %s
            WHERE id = %s
            """,
            (body.comment, request.state.actor.name, exception_id),
        )
        return read_one(conn, exception_id)


@router.post("/{exception_id}/stop", summary="보안 예외 바로 끝내기")
def stop(exception_id: ExceptionId, request: Request) -> SecurityException:
    """마지막 날을 기다리지 않고 끝낸다. 다음 질문부터 다시 막거나 가린다."""
    with connect() as conn:
        done = conn.execute(
            SQL(
                "UPDATE security_exceptions e SET stopped_at = now(), stopped_by = %s"
                " WHERE e.id = %s AND {}"
            ).format(ACTIVE),
            (request.state.actor.name, exception_id),
        )
        found = read_one(conn, exception_id)
        if done.rowcount == 0:
            raise HTTPException(409, "적용 중인 예외가 아닙니다")
        return found
