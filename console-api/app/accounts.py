import json
from datetime import date, datetime
from typing import Annotated, Literal, Self
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, Response
from psycopg import errors
from psycopg.rows import dict_row
from psycopg.sql import SQL, Identifier
from pydantic import BaseModel, Field, StringConstraints, model_validator

from app.auth import BY_TEAM, CAN_LOG_IN, PLACE, Permission, Teams, require_admin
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
Role = Literal["admin", "employee"]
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


class Grant(BaseModel):
    """직원 한 명에게 따로 줄 권한"""

    permission: Permission
    # 권한을 쓸 수 있는 팀. 비워 두면 회사 전체다
    team_ids: Annotated[list[AccountId], Field(min_length=1)] | None = None

    @model_validator(mode="after")
    def check_teams(self):
        if self.team_ids and self.permission not in BY_TEAM:
            raise ValueError("팀을 고를 수 없는 권한입니다")
        return self


class PositionGrant(BaseModel):
    """직위에 붙일 권한"""

    permission: Permission
    is_company: bool = False  # 거짓이면 그 직원의 팀에만 적용한다

    @model_validator(mode="after")
    def check_company(self):
        if not self.is_company and self.permission not in BY_TEAM:
            raise ValueError("회사 전체로만 줄 수 있는 권한입니다")
        return self


class NewPosition(BaseModel):
    name: Name


class PositionPermissions(BaseModel):
    permissions: list[PositionGrant]


class Position(BaseModel):
    id: int
    name: str
    permissions: list[PositionGrant]


class NewAccount(BaseModel):
    employee_no: EmployeeNo
    name: Name
    role: Role = "employee"
    team_id: AccountId | None = None
    position_id: AccountId | None = None
    # 비밀번호와 함께 쓰는 아이디. 비워 두면 사번이고, 비밀번호가 없는 계정이면 쓰지 않는다
    login_id: LoginId | None = None
    email: Email | None = None  # 회사 로그인에서 직원을 찾을 때 쓴다


class NewAccounts(BaseModel):
    # 비밀번호를 하나씩 해시하는 데 시간이 걸려 화면에서 적을 만큼만 받는다
    accounts: list[NewAccount] = Field(min_length=1, max_length=30)


class AccountChange(BaseModel):
    """바꿀 항목만 보낸다."""

    # 팀, 직위, 이메일에 null을 보내면 비운다
    team_id: AccountId | None = None
    position_id: AccountId | None = None
    email: Email | None = None
    role: Role | None = None
    is_active: bool | None = None
    # 사용 중지의 마지막 날(한국 시각). is_active=false와 함께 보낸다.
    # 보내지 않으면 다시 켤 때까지 중지한다
    suspended_through: date | None = None
    permissions: list[Grant] | None = None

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
    role: str
    team_id: int | None
    team: str | None
    position_id: int | None
    position: str | None
    is_active: bool  # 지금 로그인할 수 있는지. 기간이 지난 사용 중지는 true다
    suspended_through: date | None  # 사용 중지의 마지막 날. 비어 있으면 풀 때까지
    permissions: list[Grant]  # 직위 권한 말고 이 사람에게 따로 준 것만
    created_at: datetime


class AccountWithPassword(Account):
    # 비밀번호 원문. 만들 때 한 번만 보낸다. 회사 로그인만 쓰는 직원이면 비어 있다
    password: str | None


class AdminAction(BaseModel):
    id: int
    employee_no: str | None
    name: str
    action: str
    method: str
    path: str
    details: object | None
    status_code: int | None
    created_at: datetime


COLUMNS = SQL(
    """
    id, employee_no, email, name, role, team_id, position_id, created_at, {},
    {can_log_in} AS is_active,
    CASE WHEN NOT {can_log_in} THEN suspended_through END AS suspended_through,
    (SELECT login_id FROM login_passwords WHERE account_id = a.id) AS login_id,
    EXISTS (SELECT 1 FROM company_logins WHERE account_id = a.id) AS is_company_linked,
    (SELECT COALESCE(json_agg(p), '[]') FROM (
        SELECT permission,
               CASE WHEN bool_or(c.team_id IS NULL) THEN NULL
                    ELSE array_agg(c.team_id ORDER BY c.team_id) END AS team_ids
        FROM console_permissions c WHERE account_id = a.id
        GROUP BY permission ORDER BY permission
    ) p) AS permissions
    """
).format(PLACE, can_log_in=CAN_LOG_IN)
NO_PLACE = HTTPException(422, "등록되지 않은 팀 또는 직위.")
# 겹치면 안 되는 값과 그것을 막는 DB 제약의 이름
TAKEN = {
    "login_accounts_employee_no_key": "사번",
    "login_accounts_email_key": "이메일",
}
# 바꿀 수 있으면 볼 수도 있어야 한다. 공급사 키는 모델 화면에서 등록한다
VIEW_FOR = {
    "budget.edit": "budget.view",
    "model.edit": "model.view",
    "provider_key.edit": "model.view",
    "key.edit": "key.view",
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
    cur.execute("DELETE FROM login_sessions WHERE account_id = %s", (account_id,))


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


def set_permissions(cur, account_id: int, grants: list[Grant]) -> None:
    wanted: dict[str, Teams] = {}
    for grant in grants:
        teams = grant.team_ids and set(grant.team_ids)
        for name in {grant.permission, VIEW_FOR.get(grant.permission)} - {None}:
            before = wanted.get(name, set())
            is_all = before is None or teams is None
            wanted[name] = None if is_all else before | teams
    cur.execute("DELETE FROM console_permissions WHERE account_id = %s", (account_id,))
    cur.executemany(
        "INSERT INTO console_permissions (account_id, permission, team_id)"
        " VALUES (%s, %s, %s)",
        [
            (account_id, name, team)
            for name, teams in wanted.items()
            for team in ([None] if teams is None else teams)
        ],
    )


@router.patch("/{account_id}", summary="계정의 팀, 직위, 권한 변경")
def change_account(
    account_id: AccountId, body: AccountChange, request: Request
) -> Account:
    """팀과 직위를 옮기거나 권한을 바꾼다. 다음 요청부터 바로 적용된다.

    팀이 바뀌면 이 사람에게 따로 준 권한은 DB가 지운다.
    """
    is_own = account_id == request.state.actor.account_id
    if is_own and body.model_fields_set - {"email"}:
        raise HTTPException(409, "본인 계정은 이메일만 변경 가능.")
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        is_password_on = lock_password_setting(cur)
        # 전체 관리자 두 명이 동시에 서로를 내려 아무도 남지 않는 일을 막는다
        cur.execute("LOCK TABLE login_accounts IN SHARE ROW EXCLUSIVE MODE")
        cur.execute(
            SQL(
                "SELECT role = 'admin' AND {} AS is_admin"
                " FROM login_accounts WHERE id = %s"
            ).format(CAN_LOG_IN),
            (account_id,),
        )
        before = cur.fetchone()
        if before is None:
            raise HTTPException(404, "계정 없음.")
        moved = body.model_dump(
            include={"team_id", "position_id", "email"}, exclude_unset=True
        )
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
                SET role = COALESCE(%(role)s, role),
                    is_active = COALESCE(%(is_active)s, is_active),
                    suspended_through = CASE WHEN %(is_active)s::boolean IS NULL
                        THEN suspended_through ELSE %(through)s::date END
                WHERE id = %(id)s RETURNING role, {} AS is_active
                """
            ).format(CAN_LOG_IN),
            {
                "role": body.role,
                "is_active": body.is_active,
                "through": body.suspended_through,
                "id": account_id,
            },
        )
        changed = cur.fetchone()
        cur.execute(
            SQL(
                "SELECT 1 FROM login_accounts WHERE role = 'admin' AND {} LIMIT 1"
            ).format(CAN_LOG_IN)
        )
        if before["is_admin"] and cur.fetchone() is None:
            raise HTTPException(409, "전체 관리자 최소 1명 필요.")
        if changed["role"] == "admin":
            if body.permissions:
                raise HTTPException(422, "전체 관리자는 모든 권한 보유.")
            # 나중에 직원으로 내렸을 때 예전 권한이 되살아나지 않게 한다
            set_permissions(cur, account_id, [])
        elif body.permissions is not None:
            try:
                set_permissions(cur, account_id, body.permissions)
            except errors.ForeignKeyViolation as error:
                raise HTTPException(422, "등록되지 않은 팀 포함.") from error
        if changed["role"] == "employee" and not is_password_on:
            cur.execute(
                "DELETE FROM login_passwords WHERE account_id = %s", (account_id,)
            )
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


POSITIONS = """
    SELECT id, name,
           (SELECT COALESCE(json_agg(json_build_object(
                       'permission', permission, 'is_company', is_company)
                   ORDER BY permission), '[]')
            FROM position_permissions WHERE position_id = p.id) AS permissions
    FROM positions p
    WHERE %(id)s::bigint IS NULL OR id = %(id)s
    ORDER BY id
"""


@positions_router.get("", summary="직위 목록")
def list_positions() -> list[Position]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(POSITIONS, {"id": None})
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
    return Position(id=row[0], name=body.name, permissions=[])


@positions_router.put("/{position_id}/permissions", summary="직위 권한 변경")
def set_position_permissions(
    position_id: AccountId, body: PositionPermissions
) -> Position:
    """이 직위의 모든 직원에게 다음 요청부터 바로 적용된다."""
    wanted: dict[str, bool] = {}
    for grant in body.permissions:
        for name in {grant.permission, VIEW_FOR.get(grant.permission)} - {None}:
            wanted[name] = wanted.get(name, False) or grant.is_company
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT 1 FROM positions WHERE id = %s FOR UPDATE", (position_id,))
        if cur.fetchone() is None:
            raise HTTPException(404, "직위 없음.")
        cur.execute(
            "DELETE FROM position_permissions WHERE position_id = %s", (position_id,)
        )
        cur.executemany(
            "INSERT INTO position_permissions VALUES (%s, %s, %s)",
            [(position_id, name, is_company) for name, is_company in wanted.items()],
        )
        cur.execute(POSITIONS, {"id": position_id})
        return Position(**cur.fetchone())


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
    limit: Annotated[int, Query(ge=1, le=100)] = 100,
) -> list[AdminAction]:
    """누가 언제 무엇을 바꿨는지 최근 것부터 본다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT * FROM admin_actions ORDER BY id DESC LIMIT %s", (limit,))
        return [
            AdminAction(
                **row | {"details": row["details"] and json.loads(row["details"])}
            )
            for row in cur
        ]
