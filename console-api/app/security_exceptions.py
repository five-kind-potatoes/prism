"""직원이 가드레일의 검사 대상을 며칠만 풀어 달라고 신청하고, 고른 결재자들이 차례로 처리한다.

결재자와 순서, 구분(검토, 결재, 전결 등)은 신청하는 직원이 정한다.
혼자 결재까지 하는 1인 결재도 된다. 결재자는 콘솔 역할이 없어도 전자결재에서 처리한다.
결재가 모두 끝나면 보안 관리자가 승인해야 허용된다. 보안 관리자는 모든 신청을 보고,
적용 중인 예외를 일찍 끝낼 수 있다.
지금은 신청과 승인을 저장하기만 한다. 게이트웨이의 검사에는 아직 적용되지 않는다.
마지막 날이 지나면 예외는 저절로 끝난다.
"""

from datetime import date, datetime, timedelta
from typing import Annotated, Literal, Self, get_args

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request
from psycopg import Connection, errors
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    model_validator,
)

from app import gateway
from app.auth import CAN_LOG_IN, require_admin
from app.budget_requests import MyAccount, Status, Text
from app.db import connect
from app.guardrails import NEED_PII
from app.security import SERIOUS_CHECKS

Title = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, min_length=1, max_length=100, pattern=r"^[^\x00]+$"
    ),
]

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

MAX_DAYS = 30

# 결재경로의 구분. 맨 앞의 기안은 신청한 직원이라 저장하지 않는다
PassKind = Literal["검토", "협조"]  # 확인하고 다음 사람에게 넘긴다
FinalKind = Literal[
    "결재", "전결", "대결", "전대결"
]  # 결재를 끝내고 보안 관리자에게 넘긴다
ABSENT = "공석"  # 자리에 없는 사람. 차례를 건너뛴다
Absence = Literal["연가", "출장", "교육"]
Kind = PassKind | FinalKind | Literal["공석"]
FINAL = get_args(FinalKind)

ExceptionId = Annotated[int, Path(ge=1, lt=2**63)]
RowId = Annotated[int, Field(ge=1, lt=2**63)]


class Period(BaseModel):
    model_config = ConfigDict(extra="forbid")

    start_on: date
    end_on: date  # 이날까지 허용한다

    @model_validator(mode="after")
    def check_length(self) -> Self:
        if not timedelta(0) <= self.end_on - self.start_on < timedelta(MAX_DAYS):
            raise ValueError(f"기간은 1일부터 {MAX_DAYS}일까지입니다")
        return self


class PathStep(BaseModel):
    model_config = ConfigDict(extra="forbid")

    account_id: RowId
    kind: Kind
    absence: Absence | None = None  # 공석인 까닭

    @model_validator(mode="after")
    def check_absence(self) -> Self:
        if (self.kind == ABSENT) != (self.absence is not None):
            raise ValueError("공석이면 연가, 출장, 교육 중에서 고릅니다")
        return self


# 결재 순서대로
ApprovalPath = Annotated[list[PathStep], Field(min_length=1, max_length=20)]


class NewException(Period):
    item_ids: Annotated[list[RowId], Field(min_length=1, max_length=100)]
    path: ApprovalPath
    title: Title
    reason: Text


class Rejection(BaseModel):
    model_config = ConfigDict(extra="forbid")

    comment: Text


class NewGroup(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Annotated[
        str,
        StringConstraints(
            strip_whitespace=True, min_length=1, max_length=50, pattern=r"^[^\x00]+$"
        ),
    ]
    path: ApprovalPath


class Item(BaseModel):
    id: int | None  # 그사이 지운 대상이면 비어 있다
    name: str


class Approver(BaseModel):
    id: int
    name: str
    team: str | None
    position: str | None


class GroupStep(Approver):
    kind: Kind
    absence: Absence | None


class Group(BaseModel):
    """직원이 저장해 둔 결재경로"""

    id: int
    name: str
    created_at: datetime
    steps: list[GroupStep]
    missing: list[str]  # 계정이 중지돼 빠진 사람의 이름


class Team(BaseModel):
    id: int
    name: str
    parent_id: int | None  # 위 조직


class Step(BaseModel):
    """결재 한 단계. 신청한 사람과 처리하는 사람이 같은 내용을 본다."""

    name: str
    kind: Kind
    absence: Absence | None
    team: str | None  # 지금의 소속과 직위
    position: str | None
    # pending은 지금 차례, waiting은 앞사람을 기다리거나 앞에서 끝나 처리하지 않은 것
    # absent는 자리에 없어 건너뛰는 사람
    status: Literal["waiting", "pending", "approved", "rejected", "absent"]
    at: datetime | None


class MyException(BaseModel):
    id: int
    items: list[Item]
    start_on: date  # 신청한 기간
    end_on: date
    title: str | None  # 제목을 받기 전에 낸 신청이면 비어 있다
    reason: str
    status: Status
    # pending은 결재 중, review는 결재가 끝나 보안 관리자를 기다리는 것
    state: Literal[
        "pending", "review", "scheduled", "active", "ended", "rejected", "canceled"
    ]
    since: date | None  # 허용하는 첫날과 마지막 날
    through: date | None
    steps: list[Step]
    is_solo: bool  # 1인 결재. 신청한 직원이 혼자 결재까지 했다
    comment: str | None  # 반려한 이유
    decided_by: (
        str | None
    )  # 승인하거나 반려한 보안 관리자. 결재자가 반려했으면 비어 있다
    created_at: datetime
    closed_at: datetime | None
    stopped_at: datetime | None
    stopped_by: str | None


class SecurityException(MyException):
    """처리하는 사람이 보는 신청"""

    employee_no: str
    name: str
    team: str | None
    is_requestable: bool  # 그사이 대상을 지웠거나 위험한 대상으로 바꿨으면 거짓이다
    is_expired: bool  # 승인하기 전에 종료일이 지났다


class Received(SecurityException):
    is_my_turn: bool
    is_final: bool  # 마지막 결재자. 승인하면 보안 관리자에게 넘어간다
    my_kind: Kind  # 결재경로에서 내 구분
    my_at: datetime | None  # 내가 처리한 때


class Rail(BaseModel):
    """검사 대상을 한꺼번에 고르는 가드레일. 기록만 하는 대상은 뺀다."""

    id: int
    name: str
    item_ids: list[int]
    refused: list[str]  # 신청할 수 없어 함께 들어가지 않는 대상의 이름


class MyExceptions(BaseModel):
    me: Approver
    items: list[Item]  # 신청할 수 있는 검사 대상
    guardrails: list[Rail]
    suggested: Approver | None  # 처음에 넣어 둘 결재자. 가장 가까운 윗사람이다
    requests: list[MyException]  # 최근 것부터


TODAY = SQL("(now() AT TIME ZONE 'Asia/Seoul')::date")
# 승인했고 아직 끝나지 않은 예외. 시작일을 기다리는 것도 들어간다
LIVE = SQL(
    """
    (e.status = 'approved' AND e.stopped_at IS NULL AND e.through >= {}
     AND EXISTS (SELECT 1 FROM security_exception_items
                 WHERE exception_id = e.id AND item_id IS NOT NULL))
    """
).format(TODAY)
COLUMNS = SQL(
    """
    e.id, e.start_on, e.end_on, e.title, e.reason, e.status, e.since, e.through, e.comment,
    e.decided_by, e.created_at, e.closed_at, e.stopped_at, e.stopped_by,
    e.end_on < {today} AS is_expired,
    CASE WHEN e.status = 'pending' AND NOT EXISTS (
             SELECT 1 FROM security_exception_steps
             WHERE exception_id = e.id AND status IS NULL AND kind <> {absent})
         THEN 'review'
         WHEN e.status <> 'approved' THEN e.status
         WHEN NOT {live} THEN 'ended'
         WHEN e.since > {today} THEN 'scheduled' ELSE 'active' END AS state,
    (SELECT json_agg(json_build_object('id', item_id, 'name', item) ORDER BY item)
     FROM security_exception_items WHERE exception_id = e.id) AS items,
    (SELECT json_agg(json_build_object(
                'account_id', s.account_id, 'name', s.name, 'kind', s.kind,
                'absence', s.absence, 'at', s.decided_at,
                'team', t.name, 'position', p.name,
                'status', CASE WHEN s.kind = {absent} THEN 'absent'
                    WHEN s.status IS NOT NULL THEN s.status
                    WHEN e.status = 'pending' AND s.position = (
                        SELECT min(position) FROM security_exception_steps
                        WHERE exception_id = e.id AND status IS NULL
                          AND kind <> {absent})
                    THEN 'pending' ELSE 'waiting' END) ORDER BY s.position)
     FROM security_exception_steps s
     LEFT JOIN login_accounts b ON b.id = s.account_id
     LEFT JOIN teams t ON t.id = b.team_id LEFT JOIN positions p ON p.id = b.position_id
     WHERE s.exception_id = e.id) AS steps,
    a.id AS account_id, a.employee_no, a.name,
    (SELECT name FROM teams WHERE id = a.team_id) AS team
    """
).format(today=TODAY, live=LIVE, absent=ABSENT)
APPROVER = SQL(
    """
    SELECT m.id, m.name, t.name AS team, p.name AS position
    FROM login_accounts m LEFT JOIN teams t ON t.id = m.team_id
    LEFT JOIN positions p ON p.id = m.position_id
    """
)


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


def rails_of(conn: Connection, allowed: dict[int, str]) -> list[Rail]:
    """고를 대상이 없는 가드레일도 준다. 왜 고를 수 없는지 화면에서 보여 주기 위해서다."""
    rows = conn.execute(
        """
        SELECT g.id, g.name, i.id, i.name FROM guardrails g
        JOIN guardrail_members m ON m.guardrail_id = g.id
        JOIN guardrail_items i ON i.id = m.item_id
        WHERE m.action IN ('block', 'mask')
        ORDER BY g.name, g.id, i.name
        """
    ).fetchall()
    rails: dict[int, Rail] = {}
    for number, name, item, item_name in rows:
        rail = rails.setdefault(
            number, Rail(id=number, name=name, item_ids=[], refused=[])
        )
        if item in allowed:
            rail.item_ids.append(item)
        else:
            rail.refused.append(item_name)
    return list(rails.values())


def is_solo(steps: list[dict], account_id: int) -> bool:
    working = [step["account_id"] for step in steps if step["kind"] != ABSENT]
    return working == [account_id]


def read(conn: Connection, rest: SQL, values: dict) -> list[dict]:
    """rest는 WHERE부터 적는다."""
    allowed = requestable(conn)
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                "SELECT {} FROM security_exceptions e"
                " JOIN login_accounts a ON a.id = e.account_id {}"
            ).format(COLUMNS, rest),
            values,
        )
        return [
            {
                **row,
                "steps": row["steps"] or [],
                "is_solo": is_solo(row["steps"] or [], row["account_id"]),
                "is_requestable": all(i["id"] in allowed for i in row["items"]),
            }
            for row in cur
        ]


def suggest(conn: Connection, account_id: int) -> Approver | None:
    """소속 조직부터 위로 올라가며, 신청한 사람보다 직위가 높은 가장 가까운 사람을 찾는다."""
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
                {}
                JOIN login_accounts me ON me.id = %s
                JOIN org_line(me.team_id) l ON l.id = m.team_id
                -- 직위가 없으면 가장 낮은 직위로 본다
                WHERE p.rank < COALESCE((SELECT rank FROM positions WHERE id = me.position_id),
                                        (SELECT max(rank) FROM positions))
                  AND m.id IN (SELECT id FROM login_accounts WHERE {})
                ORDER BY l.depth, p.rank DESC, m.name, m.id LIMIT 1
                """
            ).format(APPROVER, CAN_LOG_IN),
            (account_id,),
        )
        row = cur.fetchone()
    return Approver(**row) if row else None


@my_router.get("/teams", summary="결재자를 찾을 조직도")
def list_teams(_: MyAccount) -> list[Team]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT id, name, parent_id FROM teams ORDER BY name, id")
        return [Team(**row) for row in cur]


@my_router.get("/approvers", summary="결재자 찾기")
def find_approvers(
    _: MyAccount,
    team_id: Annotated[int | None, Query(ge=1, lt=2**63)] = None,
    q: Annotated[str, Query(max_length=50)] = "",
) -> list[Approver]:
    """조직 하나를 고르거나 이름, 팀, 직위로 찾는다. 로그인할 수 없는 계정은 뺀다."""
    text = q.replace("\x00", "").strip()
    if team_id is None and not text:
        raise HTTPException(422, "조직이나 찾을 이름이 필요합니다")
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
                {} WHERE m.id IN (SELECT id FROM login_accounts WHERE {})
                  AND (%(team)s::bigint IS NULL OR m.team_id = %(team)s)
                  AND (%(q)s = '' OR strpos(lower(
                      concat_ws(' ', m.name, t.name, p.name)), lower(%(q)s)) > 0)
                ORDER BY p.rank, m.name, m.id LIMIT 200
                """
            ).format(APPROVER, CAN_LOG_IN),
            {"team": team_id, "q": text},
        )
        return [Approver(**row) for row in cur]


@my_router.get("", summary="내 보안 예외 신청")
def list_mine(account_id: MyAccount) -> MyExceptions:
    with connect() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(SQL("{} WHERE m.id = %s").format(APPROVER), (account_id,))
            me = Approver(**cur.fetchone())
        # 기다리거나 적용 중인 것은 오래됐어도 빠뜨리지 않는다
        rows = read(
            conn,
            SQL(
                "WHERE e.account_id = %(id)s"
                " ORDER BY (e.status = 'pending' OR {}) DESC, e.id DESC LIMIT 200"
            ).format(LIVE),
            {"id": account_id},
        )
        allowed = requestable(conn)
        return MyExceptions(
            me=me,
            guardrails=rails_of(conn, allowed),
            requests=[MyException(**row) for row in rows],
            items=[Item(id=i, name=n) for i, n in allowed.items()],
            suggested=suggest(conn, account_id),
        )


def check_path(path: list[PathStep], account_id: int) -> None:
    people = [step.account_id for step in path]
    if any(step.account_id == account_id and step.kind not in FINAL for step in path):
        raise HTTPException(422, "본인은 최종 결재하는 사람으로만 넣을 수 있습니다")
    if len(set(people)) < len(people):
        raise HTTPException(422, "같은 사람을 두 번 넣을 수 없습니다")
    working = [step.kind for step in path if step.kind != ABSENT]
    if sum(kind in FINAL for kind in working) != 1:
        names = ", ".join(FINAL)
        raise HTTPException(422, f"최종 결재할 사람({names})을 한 명 넣어 주세요")
    if working[-1] not in FINAL:
        raise HTTPException(422, "최종 결재할 사람 뒤에는 검토나 협조를 둘 수 없습니다")


@my_router.post("", status_code=201, summary="보안 예외 신청")
def create(body: NewException, account_id: MyAccount) -> MyException:
    """기다리는 신청이나 끝나지 않은 예외에 같은 대상이 있으면 받지 않는다.

    1인 결재는 바로 보안 관리자에게 넘긴다. 화면에서 한 번 더 물어보고 보낸다.
    """
    with connect() as conn:
        # 같은 사람이 동시에 두 번 보내도 아래 확인을 차례로 거친다
        conn.execute(
            "SELECT 1 FROM login_accounts WHERE id = %s FOR NO KEY UPDATE",
            (account_id,),
        )
        today = conn.execute(SQL("SELECT {}").format(TODAY)).fetchone()[0]
        if body.start_on < today:
            raise HTTPException(422, "시작일은 오늘부터 고를 수 있습니다")
        allowed = requestable(conn)
        chosen = {item: allowed.get(item) for item in body.item_ids}
        if None in chosen.values():
            raise HTTPException(409, "예외를 신청할 수 없는 검사 대상이 있습니다")
        used = conn.execute(
            SQL(
                """
                SELECT DISTINCT i.item_id FROM security_exceptions e
                JOIN security_exception_items i ON i.exception_id = e.id
                WHERE e.account_id = %s AND i.item_id = ANY(%s)
                  AND (e.status = 'pending' OR {})
                """
            ).format(LIVE),
            (account_id, list(chosen)),
        ).fetchall()
        if used:
            names = ", ".join(sorted(chosen[item] for (item,) in used))
            raise HTTPException(409, f"이미 신청했거나 허용된 검사 대상입니다: {names}")
        path = [step.account_id for step in body.path]
        check_path(body.path, account_id)
        people = dict(
            conn.execute(
                SQL(
                    "SELECT id, name FROM login_accounts WHERE id = ANY(%s) AND {}"
                ).format(CAN_LOG_IN),
                (path,),
            ).fetchall()
        )
        if len(people) < len(path):
            raise HTTPException(409, "결재할 수 없는 직원이 있습니다")
        number = conn.execute(
            "INSERT INTO security_exceptions (account_id, start_on, end_on, title, reason)"
            " VALUES (%s, %s, %s, %s, %s) RETURNING id",
            (account_id, body.start_on, body.end_on, body.title, body.reason),
        ).fetchone()[0]
        with conn.cursor() as cur:
            cur.executemany(
                "INSERT INTO security_exception_items VALUES (%s, %s, %s)",
                [(number, item, name) for item, name in chosen.items()],
            )
            cur.executemany(
                "INSERT INTO security_exception_steps"
                " (exception_id, position, account_id, name, kind, absence)"
                " VALUES (%s, %s, %s, %s, %s, %s)",
                [
                    (
                        number,
                        n,
                        step.account_id,
                        people[step.account_id],
                        step.kind,
                        step.absence,
                    )
                    for n, step in enumerate(body.path, 1)
                ],
            )
        [row] = read(conn, SQL("WHERE e.id = %(id)s"), {"id": number})
        if row["is_solo"]:
            finish_step(conn, number, account_id, "approved")
            [row] = read(conn, SQL("WHERE e.id = %(id)s"), {"id": number})
        return MyException(**row)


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


@my_router.get("/groups", summary="보고경로그룹")
def list_groups(account_id: MyAccount) -> list[Group]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
                SELECT g.id, g.name, g.created_at,
                    COALESCE(json_agg(json_build_object(
                        'id', a.id, 'name', a.name, 'team', t.name, 'position', p.name,
                        'kind', s.kind, 'absence', s.absence) ORDER BY s.position)
                        FILTER (WHERE a.can_log_in), '[]') AS steps,
                    COALESCE(json_agg(a.name ORDER BY s.position)
                        FILTER (WHERE NOT a.can_log_in), '[]') AS missing
                FROM approval_groups g
                LEFT JOIN approval_group_steps s ON s.group_id = g.id
                LEFT JOIN (SELECT id, name, team_id, position_id, {} AS can_log_in
                           FROM login_accounts) a ON a.id = s.account_id
                LEFT JOIN teams t ON t.id = a.team_id
                LEFT JOIN positions p ON p.id = a.position_id
                WHERE g.account_id = %s GROUP BY g.id ORDER BY g.name
                """
            ).format(CAN_LOG_IN),
            (account_id,),
        )
        return [Group(**row) for row in cur]


@my_router.post("/groups", status_code=201, summary="보고경로그룹 저장")
def save_group(body: NewGroup, account_id: MyAccount) -> None:
    check_path(body.path, account_id)
    with connect() as conn:
        try:
            number = conn.execute(
                "INSERT INTO approval_groups (account_id, name) VALUES (%s, %s)"
                " RETURNING id",
                (account_id, body.name),
            ).fetchone()[0]
            with conn.cursor() as cur:
                cur.executemany(
                    "INSERT INTO approval_group_steps VALUES (%s, %s, %s, %s, %s)",
                    [
                        (number, n, step.account_id, step.kind, step.absence)
                        for n, step in enumerate(body.path, 1)
                    ],
                )
        except errors.UniqueViolation as error:
            raise HTTPException(409, "같은 이름의 그룹이 있습니다") from error
        except errors.ForeignKeyViolation as error:
            raise HTTPException(409, "결재할 수 없는 직원이 있습니다") from error


@my_router.delete("/groups/{group_id}", status_code=204, summary="보고경로그룹 삭제")
def delete_group(
    group_id: Annotated[int, Path(ge=1, lt=2**63)], account_id: MyAccount
) -> None:
    with connect() as conn:
        done = conn.execute(
            "DELETE FROM approval_groups WHERE id = %s AND account_id = %s",
            (group_id, account_id),
        )
        if done.rowcount == 0:
            raise HTTPException(404, "그룹을 찾을 수 없습니다")


def received(row: dict, account_id: int) -> Received:
    mine = next(s for s in row["steps"] if s["account_id"] == account_id)
    return Received(
        **row,
        is_my_turn=mine["status"] == "pending",
        is_final=mine["kind"] in FINAL,
        my_kind=mine["kind"],
        my_at=mine["at"],
    )


@my_router.get("/received", summary="받은 보안 예외 결재")
def list_received(account_id: MyAccount) -> list[Received]:
    """내가 처리할 것과 처리한 것. 앞사람을 기다리는 것은 차례가 와야 보인다."""
    with connect() as conn:
        rows = read(
            conn,
            SQL(
                """
                JOIN security_exception_steps mine
                    ON mine.exception_id = e.id AND mine.account_id = %(id)s
                WHERE mine.status IS NOT NULL OR (
                    e.status = 'pending' AND mine.kind <> %(absent)s
                    AND NOT EXISTS (
                        SELECT 1 FROM security_exception_steps
                        WHERE exception_id = e.id AND status IS NULL
                          AND kind <> %(absent)s AND position < mine.position))
                ORDER BY mine.status IS NULL DESC, mine.decided_at DESC, e.id LIMIT 500
                """
            ),
            {"id": account_id, "absent": ABSENT},
        )
        return [received(row, account_id) for row in rows]


def check_allowable(found: SecurityException) -> None:
    if not found.is_requestable:
        raise HTTPException(409, "지금은 예외를 줄 수 없는 검사 대상이 있습니다")
    if found.is_expired:
        raise HTTPException(409, "신청한 기간이 지났습니다")


def lock_turn(conn: Connection, exception_id: int, account_id: int) -> Received:
    """처리할 신청을 잠그고 내 차례인지 확인한다. 동시에 눌러도 한 번만 처리된다."""
    conn.execute(
        "SELECT 1 FROM security_exceptions WHERE id = %s FOR UPDATE", (exception_id,)
    )
    rows = read(conn, SQL("WHERE e.id = %(id)s"), {"id": exception_id})
    if not rows or account_id not in {s["account_id"] for s in rows[0]["steps"]}:
        raise HTTPException(404, "받은 결재를 찾을 수 없습니다")
    found = received(rows[0], account_id)
    if found.status != "pending":
        raise HTTPException(409, "이미 끝난 신청입니다")
    if not found.is_my_turn:
        raise HTTPException(409, "지금은 처리할 차례가 아닙니다")
    return found


def finish_step(
    conn: Connection, exception_id: int, account_id: int, status: str
) -> None:
    conn.execute(
        "UPDATE security_exception_steps SET status = %s, decided_at = now()"
        " WHERE exception_id = %s AND account_id = %s",
        (status, exception_id, account_id),
    )


def read_received(conn: Connection, exception_id: int, account_id: int) -> Received:
    [row] = read(conn, SQL("WHERE e.id = %(id)s"), {"id": exception_id})
    return received(row, account_id)


@my_router.post("/received/{exception_id}/approve", summary="보안 예외 결재 승인")
def approve(exception_id: ExceptionId, account_id: MyAccount) -> Received:
    """다음 결재자에게 넘긴다. 마지막 결재자가 승인하면 보안 관리자에게 넘어간다."""
    with connect() as conn:
        found = lock_turn(conn, exception_id, account_id)
        check_allowable(found)
        finish_step(conn, exception_id, account_id, "approved")
        return read_received(conn, exception_id, account_id)


@my_router.post("/received/{exception_id}/reject", summary="보안 예외 결재 반려")
def reject(
    exception_id: ExceptionId, body: Rejection, account_id: MyAccount
) -> Received:
    """남은 결재자에게 넘기지 않고 끝낸다. 이유는 신청한 직원에게 보인다."""
    with connect() as conn:
        lock_turn(conn, exception_id, account_id)
        finish_step(conn, exception_id, account_id, "rejected")
        conn.execute(
            "UPDATE security_exceptions SET status = 'rejected', closed_at = now(),"
            " comment = %s WHERE id = %s",
            (body.comment, exception_id),
        )
        return read_received(conn, exception_id, account_id)


@router.get("", summary="보안 예외 신청 목록")
def list_exceptions(
    status: Annotated[Status | None, Query()] = None,
) -> list[SecurityException]:
    """최근 것부터 500건."""
    with connect() as conn:
        rows = read(
            conn,
            SQL(
                "WHERE %(status)s::text IS NULL OR e.status = %(status)s"
                " ORDER BY e.id DESC LIMIT 500"
            ),
            {"status": status},
        )
        return [SecurityException(**row) for row in rows]


def read_one(conn: Connection, exception_id: int) -> SecurityException:
    rows = read(conn, SQL("WHERE e.id = %(id)s"), {"id": exception_id})
    if not rows:
        raise HTTPException(404, "신청을 찾을 수 없습니다")
    return SecurityException(**rows[0])


def lock_review(conn: Connection, exception_id: int) -> SecurityException:
    """보안 관리자가 처리할 신청을 잠그고 결재가 끝났는지 확인한다."""
    conn.execute(
        "SELECT 1 FROM security_exceptions WHERE id = %s FOR UPDATE", (exception_id,)
    )
    found = read_one(conn, exception_id)
    if found.status != "pending":
        raise HTTPException(409, "이미 끝난 신청입니다")
    if found.state != "review":
        raise HTTPException(409, "아직 결재 중인 신청입니다")
    return found


@router.post("/{exception_id}/approve", summary="보안 예외 관리자 승인")
def approve_review(
    exception_id: ExceptionId, request: Request, body: Period | None = None
) -> SecurityException:
    """결재가 끝난 신청을 허용한다.

    기간은 신청한 기간 안에서 줄일 수 있다. 시작일이 지났으면 오늘부터 허용한다.
    """
    with connect() as conn:
        found = lock_review(conn, exception_id)
        check_allowable(found)
        allowed = body or found
        if allowed.start_on < found.start_on or allowed.end_on > found.end_on:
            raise HTTPException(422, "신청한 기간 안에서만 승인할 수 있습니다")
        today = conn.execute(SQL("SELECT {}").format(TODAY)).fetchone()[0]
        if allowed.end_on < today:
            raise HTTPException(422, "종료일은 오늘부터 고를 수 있습니다")
        conn.execute(
            "UPDATE security_exceptions SET status = 'approved', closed_at = now(),"
            " since = %s, through = %s, decided_by = %s WHERE id = %s",
            (
                max(allowed.start_on, today),
                allowed.end_on,
                request.state.actor.name,
                exception_id,
            ),
        )
        return read_one(conn, exception_id)


@router.post("/{exception_id}/reject", summary="보안 예외 관리자 반려")
def reject_review(
    exception_id: ExceptionId, body: Rejection, request: Request
) -> SecurityException:
    """결재가 끝난 신청을 허용하지 않는다. 이유는 신청한 직원에게 보인다."""
    with connect() as conn:
        lock_review(conn, exception_id)
        conn.execute(
            "UPDATE security_exceptions SET status = 'rejected', closed_at = now(),"
            " comment = %s, decided_by = %s WHERE id = %s",
            (body.comment, request.state.actor.name, exception_id),
        )
        return read_one(conn, exception_id)


@router.post("/{exception_id}/stop", summary="보안 예외 바로 끝내기")
def stop(exception_id: ExceptionId, request: Request) -> SecurityException:
    """마지막 날을 기다리지 않고 끝낸다. 아직 시작하지 않은 예외도 끝낼 수 있다."""
    with connect() as conn:
        done = conn.execute(
            SQL(
                "UPDATE security_exceptions e SET stopped_at = now(), stopped_by = %s"
                " WHERE e.id = %s AND {}"
            ).format(LIVE),
            (request.state.actor.name, exception_id),
        )
        found = read_one(conn, exception_id)
        if done.rowcount == 0:
            raise HTTPException(409, "적용 중인 예외가 아닙니다")
        return found
