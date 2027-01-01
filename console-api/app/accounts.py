import json
from datetime import date, datetime
from typing import Annotated, Literal, Self
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, Response
from psycopg import errors
from psycopg.rows import dict_row
from psycopg.sql import SQL, Identifier
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from app.action_words import Words, category_of, failure_of, label_of
from app.auth import CAN_LOG_IN, COMPANY_ROLES, PLACE, ROLE, ROLES, require_admin
from app.db import connect
from app.passwords import hash_password, new_password
from app.teams import Name

router = APIRouter(
    prefix="/accounts", dependencies=[Depends(require_admin)], tags=["계정"]
)
actions_router = APIRouter(
    prefix="/admin-actions", dependencies=[Depends(require_admin)], tags=["작업 기록"]
)

positions_router = APIRouter(
    prefix="/positions", dependencies=[Depends(require_admin)], tags=["직위"]
)

KOREA = ZoneInfo("Asia/Seoul")
Role = Literal[
    "admin",
    "org_manager",
    "budget_manager",
    "developer",
    "security_admin",
    "auditor",
    "employee",
]
EmployeeNo = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, to_lower=True, pattern=r"(?i)^[a-z0-9][a-z0-9._-]{0,49}$"
    ),
]
LoginId = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True,
        to_lower=True,
        pattern=r"(?i)^[a-z0-9][a-z0-9._@+-]{0,99}$",
    ),
]
Email = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True,
        to_lower=True,
        max_length=200,
        pattern=r"^[^@\s]+@[^@\s]+$",
    ),
]
AccountId = Annotated[int, Path(ge=1, le=2**63 - 1)]


class RoleChange(BaseModel):
    """여러 사람에게 같은 역할을 준다."""

    account_ids: Annotated[list[AccountId], Field(min_length=1, max_length=2000)]
    role: Role
    # 맡을 조직. 그 아래 조직도 모두 맡는다. 비워 두면 각자 자기가 속한 조직이다
    team_ids: Annotated[list[AccountId], Field(min_length=1)] | None = None

    @model_validator(mode="after")
    def check_teams(self) -> Self:
        if self.team_ids and self.role not in ROLES.keys() - COMPANY_ROLES:
            raise ValueError("조직을 고를 수 없는 역할입니다")
        return self


class NewPosition(BaseModel):
    name: Name


class Position(BaseModel):
    id: int
    name: str


class NewAccount(BaseModel):
    employee_no: EmployeeNo
    name: Name
    role: Literal["admin", "employee"] = "employee"
    team_id: AccountId | None = None
    position_id: AccountId | None = None
    # 비밀번호와 함께 쓰는 아이디. 비워 두면 사번이고, 비밀번호가 없는 계정이면 쓰지 않는다
    login_id: LoginId | None = None
    email: Email | None = None  # 회사 로그인에서 직원을 찾을 때 쓴다


class NewAccounts(BaseModel):
    # 비밀번호를 하나씩 해시하는 데 시간이 걸려 화면에서 적을 만큼만 받는다
    accounts: list[NewAccount] = Field(min_length=1, max_length=30)


class AccountChange(BaseModel):
    """바꿀 항목만 보낸다. 역할은 PUT /accounts/roles로 바꾼다."""

    # 역할을 함께 보내면 조용히 빠뜨리지 않고 거부한다
    model_config = ConfigDict(extra="forbid")

    # 팀, 직위, 이메일에 null을 보내면 비운다
    team_id: AccountId | None = None
    position_id: AccountId | None = None
    email: Email | None = None
    is_active: bool | None = None
    # 사용 중지의 마지막 날(한국 시각). is_active=false와 함께 보낸다.
    # 보내지 않으면 다시 켤 때까지 중지한다
    suspended_through: date | None = None

    @model_validator(mode="after")
    def check_suspension(self) -> Self:
        if self.suspended_through is None:
            return self
        if self.is_active is not False:
            raise ValueError("종료일은 사용 중지와 함께 입력 필요.")
        if self.suspended_through < datetime.now(KOREA).date():
            raise ValueError("종료일은 오늘 이후로 입력 필요.")
        return self


class Account(BaseModel):
    id: int
    employee_no: str
    login_id: str | None  # 비밀번호로 로그인하지 않는 계정이면 비어 있다
    email: str | None
    is_company_linked: bool  # 회사 계정으로 로그인한 적이 있다
    name: str
    role: Role
    scope_ids: list[int]  # 맡은 조직. 그 아래 조직은 넣지 않고, 회사 전체면 비어 있다
    team_id: int | None
    team: str | None
    position_id: int | None
    position: str | None
    is_active: bool  # 지금 로그인할 수 있는지. 기간이 지난 사용 중지는 true다
    suspended_through: date | None  # 사용 중지의 마지막 날. 비어 있으면 풀 때까지
    left_at: datetime | None  # 직원 명단에서 빠져 퇴사 처리한 시각
    # 직원 명단 파일로 받은 시각. 있으면 이메일, 팀, 직위를 바꿀 수 없다
    hr_synced_at: datetime | None
    created_at: datetime


class AccountWithPassword(Account):
    # 비밀번호 원문. 만들 때 한 번만 보낸다. 회사 로그인만 쓰는 직원이면 비어 있다
    password: str | None


class AdminAction(BaseModel):
    id: int
    employee_no: str | None
    name: str
    team: str | None  # 작업한 사람이 지금 속한 부서
    action: str
    method: str
    path: str
    details: object | None
    status_code: int | None
    created_at: datetime
    # 아래는 모두 저장된 값이 아니라 위의 기록을 읽기 쉽게 바꾼 것이다
    category: str
    label: str
    target_kind: str
    target: str | None
    facts: list[tuple[str, str]]
    summary: str
    failure: str | None


COLUMNS = SQL(
    """
    id, employee_no, email, name, team_id, position_id, hr_synced_at, left_at, created_at, {},
    {role} AS role,
    ARRAY(SELECT r.team_id FROM console_roles r
          WHERE account_id = a.id AND r.team_id IS NOT NULL
          ORDER BY r.team_id) AS scope_ids,
    {can_log_in} AS is_active,
    CASE WHEN NOT {can_log_in} THEN suspended_through END AS suspended_through,
    (SELECT login_id FROM login_passwords WHERE account_id = a.id) AS login_id,
    EXISTS (SELECT 1 FROM company_logins WHERE account_id = a.id) AS is_company_linked
    """
).format(PLACE, role=ROLE, can_log_in=CAN_LOG_IN)
NO_PLACE = HTTPException(422, "등록되지 않은 팀 또는 직위.")
# 겹치면 안 되는 값과 그것을 막는 DB 제약의 이름
TAKEN = {
    "login_accounts_employee_no_key": "사번",
    "login_accounts_email_key": "이메일",
}


def lock_password_setting(cur) -> bool:
    """직원도 비밀번호를 쓰는 회사인지.

    직원 비밀번호를 끄고 지우는 사이에 새로 생기지 않게 설정을 잠근다.
    서로 기다리다 멈추지 않도록 계정보다 먼저 부른다.
    """
    cur.execute("SELECT is_password_on FROM login_settings FOR SHARE")
    return cur.fetchone()["is_password_on"]


def insert_account(new: NewAccount) -> AccountWithPassword:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        return add_account(cur, new, lock_password_setting(cur))


def add_account(cur, new: NewAccount, is_password_on: bool) -> AccountWithPassword:
    cur.execute(
        "INSERT INTO login_accounts"
        " (employee_no, email, name, role, team_id, position_id)"
        " VALUES (%s, %s, %s, %s, %s, %s) RETURNING id",
        (
            new.employee_no,
            new.email,
            new.name,
            new.role,
            new.team_id,
            new.position_id,
        ),
    )
    account_id = cur.fetchone()["id"]
    password = None
    if is_password_on or new.role == "admin":
        password = new_password()
        cur.execute(
            "INSERT INTO login_passwords (login_id, account_id, password_hash)"
            " VALUES (%s, %s, %s)",
            (new.login_id or new.employee_no, account_id, hash_password(password)),
        )
    return AccountWithPassword(**read_account(cur, account_id), password=password)


def read_account(cur, account_id: int) -> dict:
    cur.execute(
        SQL("SELECT {} FROM login_accounts a WHERE id = %s").format(COLUMNS),
        (account_id,),
    )
    return cur.fetchone()


def close_sessions(cur, account_id: int) -> None:
    """화면과 개발 도구의 로그인을 모두 끝낸다."""
    cur.execute("DELETE FROM login_sessions WHERE account_id = %s", (account_id,))
    cur.execute("DELETE FROM tool_logins WHERE account_id = %s", (account_id,))


@router.get("", summary="계정 목록")
def list_accounts() -> list[Account]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL("SELECT {} FROM login_accounts a ORDER BY employee_no").format(COLUMNS)
        )
        return [Account(**row) for row in cur]


@router.post("", status_code=201, summary="계정 등록")
def create_account(body: NewAccount, response: Response) -> AccountWithPassword:
    """비밀번호는 서버가 만들고 이 응답에서만 보여준다.

    직원 비밀번호를 꺼 두었으면 전체 관리자만 비밀번호를 받는다.
    """
    try:
        account = insert_account(body)
    except errors.UniqueViolation as error:
        raise HTTPException(409, "이미 등록된 사번, 아이디 또는 이메일.") from error
    except errors.ForeignKeyViolation as error:
        raise NO_PLACE from error
    response.headers["Cache-Control"] = "no-store"
    return account


@router.post("/batch", status_code=201, summary="계정 여러 개 등록")
def create_accounts(body: NewAccounts, response: Response) -> list[AccountWithPassword]:
    """한 줄이라도 등록할 수 없으면 아무도 등록하지 않고, 몇 번째 줄인지 알려준다."""
    made = []
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        is_password_on = lock_password_setting(cur)
        for number, new in enumerate(body.accounts, start=1):
            where = f"{number}번째 줄({new.employee_no})"
            try:
                made.append(add_account(cur, new, is_password_on))
            except errors.UniqueViolation as error:
                name = TAKEN.get(error.diag.constraint_name, "로그인 아이디")
                raise HTTPException(409, f"{where}: 이미 등록된 {name}.") from error
            except errors.ForeignKeyViolation as error:
                raise HTTPException(422, f"{where}: {NO_PLACE.detail}") from error
    response.headers["Cache-Control"] = "no-store"
    return made


def lock_accounts(cur) -> None:
    """전체 관리자 두 명이 동시에 서로를 내려 아무도 남지 않는 일을 막는다."""
    cur.execute("LOCK TABLE login_accounts IN SHARE ROW EXCLUSIVE MODE")


def find_admins(cur) -> set[int]:
    """지금 로그인할 수 있는 전체 관리자"""
    cur.execute(
        SQL("SELECT id FROM login_accounts WHERE role = 'admin' AND {}").format(
            CAN_LOG_IN
        )
    )
    return {row["id"] for row in cur}


def keep_admin(cur, before: set[int]) -> None:
    if before and not find_admins(cur):
        raise HTTPException(409, "전체 관리자 최소 1명 필요.")


@router.put("/roles", summary="콘솔 역할 변경")
def set_roles(body: RoleChange, request: Request) -> list[Account]:
    """고른 사람들의 역할을 바꾼다. 다음 요청부터 바로 적용된다.

    한 명이라도 바꿀 수 없으면 아무도 바꾸지 않는다.
    """
    ids = sorted(set(body.account_ids))
    if request.state.actor.account_id in ids:
        raise HTTPException(409, "본인 역할은 변경 불가.")
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        is_password_on = lock_password_setting(cur)
        lock_accounts(cur)
        admins = find_admins(cur)
        cur.execute(
            "UPDATE login_accounts SET role = %s WHERE id = ANY(%s)"
            " RETURNING name, team_id",
            ("admin" if body.role == "admin" else "employee", ids),
        )
        found = cur.fetchall()
        if len(found) != len(ids):
            raise HTTPException(404, "계정 없음.")
        keep_admin(cur, admins)
        cur.execute("DELETE FROM console_roles WHERE account_id = ANY(%s)", (ids,))
        if body.role in COMPANY_ROLES:
            cur.execute(
                "INSERT INTO console_roles (account_id, role)"
                " SELECT unnest(%s::bigint[]), %s",
                (ids, body.role),
            )
        elif body.role in ROLES:
            alone = [row["name"] for row in found if row["team_id"] is None]
            if body.team_ids is None and alone:
                names = ", ".join(alone[:5]) + (" 등" if len(alone) > 5 else "")
                raise HTTPException(422, f"소속 팀이 없어 맡을 조직 선택 필요: {names}")
            try:
                cur.execute(
                    """
                    INSERT INTO console_roles (account_id, team_id, role)
                    SELECT DISTINCT a.id, given.team_id, %(role)s
                    FROM login_accounts a CROSS JOIN LATERAL unnest(
                        COALESCE(%(teams)s::bigint[], ARRAY[a.team_id])
                    ) AS given (team_id)
                    WHERE a.id = ANY(%(ids)s)
                    """,
                    {"role": body.role, "teams": body.team_ids, "ids": ids},
                )
            except errors.ForeignKeyViolation as error:
                raise HTTPException(422, "등록되지 않은 조직 포함.") from error
        if body.role != "admin" and not is_password_on:
            cur.execute(
                "DELETE FROM login_passwords WHERE account_id = ANY(%s)", (ids,)
            )
        cur.execute(
            SQL(
                "SELECT {} FROM login_accounts a WHERE id = ANY(%s) ORDER BY employee_no"
            ).format(COLUMNS),
            (ids,),
        )
        return [Account(**row) for row in cur]


def refuse_hr(cur, account_id: int) -> None:
    """인사 시스템에서 받은 정보는 전체 관리자도 바꿀 수 없다. 사용 중지는 할 수 있다."""
    cur.execute("SELECT hr_synced_at FROM login_accounts WHERE id = %s", (account_id,))
    row = cur.fetchone()
    if row and row["hr_synced_at"]:
        raise HTTPException(
            409,
            "인사 시스템에서 받은 직원 정보는 변경 불가. 직원 명단 다시 올리기 필요.",
        )


@router.patch("/{account_id}", summary="계정의 팀, 직위, 사용 여부 변경")
def change_account(
    account_id: AccountId, body: AccountChange, request: Request
) -> Account:
    """팀이 바뀌면 이 사람의 콘솔 역할은 DB가 거둔다. 전체 관리자는 그대로다."""
    is_own = account_id == request.state.actor.account_id
    if is_own and body.model_fields_set - {"email"}:
        raise HTTPException(409, "본인 계정은 이메일만 변경 가능.")
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        lock_accounts(cur)
        admins = find_admins(cur)
        moved = body.model_dump(
            include={"team_id", "position_id", "email"}, exclude_unset=True
        )
        if moved:
            refuse_hr(cur, account_id)
        try:
            for column, value in moved.items():
                cur.execute(
                    SQL("UPDATE login_accounts SET {} = %s WHERE id = %s").format(
                        Identifier(column)
                    ),
                    (value, account_id),
                )
        except errors.ForeignKeyViolation as error:
            raise NO_PLACE from error
        except errors.UniqueViolation as error:
            raise HTTPException(409, "이미 등록된 이메일.") from error
        cur.execute(
            SQL(
                """
                UPDATE login_accounts
                SET is_active = COALESCE(%(is_active)s, is_active),
                    suspended_through = CASE WHEN %(is_active)s::boolean IS NULL
                        THEN suspended_through ELSE %(through)s::date END,
                    -- 다시 켜거나 기간을 정해 중지하면 퇴사한 사람이 아니다
                    left_at = CASE WHEN %(is_active)s OR %(through)s::date IS NOT NULL
                        THEN NULL ELSE left_at END
                WHERE id = %(id)s RETURNING {} AS is_active
                """
            ).format(CAN_LOG_IN),
            {
                "is_active": body.is_active,
                "through": body.suspended_through,
                "id": account_id,
            },
        )
        changed = cur.fetchone()
        if changed is None:
            raise HTTPException(404, "계정 없음.")
        keep_admin(cur, admins)
        if not changed["is_active"]:
            close_sessions(cur, account_id)
        return Account(**read_account(cur, account_id))


@router.post("/{account_id}/reset-password", summary="비밀번호 만들기, 재설정")
def reset_password(account_id: AccountId, response: Response) -> AccountWithPassword:
    """새 비밀번호를 만들고, 그 사람의 로그인을 모두 끊는다."""
    password = new_password()
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        is_password_on = lock_password_setting(cur)
        # 계정을 잠가 두면, 이전 비밀번호로 막 로그인하던 사람도 아래에서 함께 끊긴다
        cur.execute(
            "SELECT employee_no, role FROM login_accounts WHERE id = %s FOR UPDATE",
            (account_id,),
        )
        found = cur.fetchone()
        if found is None:
            raise HTTPException(404, "계정 없음.")
        if found["role"] != "admin" and not is_password_on:
            raise HTTPException(409, "직원은 회사 계정으로만 로그인 가능.")
        try:
            # 비밀번호가 없던 계정이면 사번을 아이디로 해서 만든다
            cur.execute(
                """
                INSERT INTO login_passwords (login_id, account_id, password_hash)
                VALUES (%s, %s, %s)
                ON CONFLICT (account_id)
                DO UPDATE SET password_hash = EXCLUDED.password_hash
                RETURNING login_id
                """,
                (found["employee_no"], account_id, hash_password(password)),
            )
        except errors.UniqueViolation as error:
            raise HTTPException(
                409, "다른 계정이 로그인 아이디로 사용 중인 사번."
            ) from error
        login_id = cur.fetchone()["login_id"]
        close_sessions(cur, account_id)
        cur.execute("DELETE FROM login_failures WHERE login_id = %s", (login_id,))
        account = read_account(cur, account_id)
    response.headers["Cache-Control"] = "no-store"
    return AccountWithPassword(**account, password=password)


@router.delete("/{account_id}/company-login", summary="회사 계정 연결 끊기")
def unlink_company_login(account_id: AccountId) -> Account:
    """로그인을 모두 끊는다. 다음에 회사 계정으로 들어올 때 직원을 다시 찾아 잇는다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("DELETE FROM company_logins WHERE account_id = %s", (account_id,))
        close_sessions(cur, account_id)
        account = read_account(cur, account_id)
    if account is None:
        raise HTTPException(404, "계정 없음.")
    return Account(**account)


@positions_router.get("", summary="직위 목록")
def list_positions() -> list[Position]:
    """직위는 정보일 뿐이다. 콘솔에서 할 수 있는 일은 역할이 정한다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT id, name FROM positions ORDER BY rank, id")
        return [Position(**row) for row in cur]


@positions_router.post("", status_code=201, summary="직위 추가")
def create_position(body: NewPosition) -> Position:
    try:
        with connect() as conn:
            row = conn.execute(
                "INSERT INTO positions (name) VALUES (%s) RETURNING id", (body.name,)
            ).fetchone()
    except errors.UniqueViolation as error:
        raise HTTPException(409, "이미 등록된 직위.") from error
    return Position(id=row[0], name=body.name)


@positions_router.delete("/{position_id}", status_code=204, summary="직위 삭제")
def delete_position(position_id: AccountId) -> None:
    try:
        with connect() as conn:
            deleted = conn.execute(
                "DELETE FROM positions WHERE id = %s", (position_id,)
            ).rowcount
    except errors.ForeignKeyViolation as error:
        raise HTTPException(409, "해당 직위의 직원이 있어 삭제 불가.") from error
    if not deleted:
        raise HTTPException(404, "직위 없음.")


@actions_router.get("", summary="최근 관리 작업")
def list_actions(
    limit: Annotated[int, Query(ge=1, le=1000)] = 100,
    before: Annotated[int, Query(ge=1, lt=2**63)] = 2**63 - 1,
) -> list[AdminAction]:
    """누가 언제 무엇을 바꿨는지 최근 것부터 본다.

    더 오래된 것은 받은 마지막 id를 before에 넣어 이어서 받는다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT l.*, t.name AS team
            FROM admin_actions l
            LEFT JOIN login_accounts a ON a.employee_no = l.employee_no
            LEFT JOIN teams t ON t.id = a.team_id
            WHERE l.id < %s ORDER BY l.id DESC LIMIT %s
            """,
            (before, limit),
        )
        rows = [
            row | {"details": row["details"] and json.loads(row["details"])}
            for row in cur
        ]
        words = Words(conn, rows)
    return [
        AdminAction(
            **row,
            category=category_of(row["path"]),
            label=label_of(row),
            target_kind=target[0],
            target=target[1],
            facts=words.facts(row),
            summary=words.summary(row),
            failure=failure_of(row["status_code"]),
        )
        for row in rows
        for target in [words.target(row) or ("", None)]
    ]
