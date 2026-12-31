import os
import secrets
from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, HTTPException, Request, Response
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import BaseModel, Field, SecretStr

from app.auth import (
    CAN_LOG_IN,
    COOKIES,
    PLACE,
    ROLE,
    SCOPE,
    Actor,
    App,
    Teams,
    can_open_console,
    find_session,
    make_actor,
    refuse_other_site,
    token_hash,
)
from app.db import connect
from app.employee_limits import SELECT as EMPLOYEE_USAGE
from app.limits import MONTH_START
from app.passwords import check_password, hash_password

router = APIRouter(prefix="/auth", tags=["로그인"])

SESSION_HOURS = 3  # 화면의 새로고침 단추를 누르면 이때부터 다시 센다
MAX_FAILURES = 5  # 이만큼 틀리면
LOCK_MINUTES = 10  # 첫 실패부터 이 시간이 지날 때까지 막는다
# HTTPS에서만 쿠키를 보낸다. HTTPS가 없는 노트북에서만 false로 둔다
IS_COOKIE_SECURE = os.environ.get("SESSION_COOKIE_SECURE", "true") != "false"

# 없는 아이디도 똑같이 계산한다. 응답 시간으로 아이디가 있는지 알아내지 못하게 한다
NOBODY = hash_password(secrets.token_urlsafe())
# 아이디와 비밀번호 중 무엇이 틀렸는지 알려 주지 않는다
WRONG = HTTPException(401, "아이디 또는 비밀번호 불일치.")


# 이번 달에 내 한도에서 쓴 금액을 서비스마다 더한다. 합계는 EMPLOYEE_USAGE와 같다
MY_SERVICES = SQL(
    """
    SELECT COALESCE(s.name, k.name) AS name, count(*) AS requests,
           COALESCE(sum(r.budget_usd), 0) AS used_usd
    FROM request_logs r JOIN api_keys k ON k.id = r.api_key_id
    LEFT JOIN services s ON s.id = k.service_id
    WHERE r.account_id = %s AND r.created_at >= {}
    GROUP BY 1 ORDER BY used_usd DESC, name
    """
).format(MONTH_START)


class Login(BaseModel):
    login_id: Annotated[str, Field(min_length=1, max_length=100)]  # 사번이나 이메일
    password: Annotated[SecretStr, Field(min_length=1, max_length=200)]
    app: App


class Me(BaseModel):
    employee_no: str
    name: str
    role: str
    team: str | None
    position: str | None
    expires_in: int  # 로그인이 끝날 때까지 남은 초. 화면이 남은 시간을 보여준다
    permissions: dict[str, Teams]  # 권한마다 적용되는 조직 번호. null이면 회사 전체


class MyService(BaseModel):
    name: str
    used_usd: Decimal
    requests: int


class MyUsage(BaseModel):
    used_usd: Decimal  # 이번 달에 내 한도에서 쓴 금액
    limit_usd: Decimal | None  # 비어 있으면 한도가 없다
    used_percent: float | None  # 한도가 없거나 0이면 비어 있다
    services: list[MyService]  # 어디에 썼는지. 많이 쓴 것부터


def me(actor: Actor) -> Me:
    return Me(
        employee_no=actor.employee_no,
        name=actor.name,
        role=actor.role,
        team=actor.team,
        position=actor.position,
        expires_in=actor.expires_in,
        permissions=actor.permissions,
    )


def count_try(login_id: str) -> int:
    """비밀번호를 확인하기 전에 먼저 센다. 한꺼번에 여러 번 시도해도 한도를 못 넘는다."""
    with connect() as conn:
        conn.execute(
            "DELETE FROM login_failures"
            " WHERE started_at < now() - make_interval(mins => %s)",
            (LOCK_MINUTES,),
        )
        count = conn.execute(
            """
            INSERT INTO login_failures (login_id, count, started_at)
            VALUES (%s, 1, now())
            ON CONFLICT (login_id) DO UPDATE SET count = login_failures.count + 1
            RETURNING count
            """,
            (login_id,),
        ).fetchone()[0]
    if count > MAX_FAILURES:
        raise HTTPException(
            429,
            f"로그인 실패 횟수 초과. {LOCK_MINUTES}분 후 재시도.",
            headers={"Retry-After": str(LOCK_MINUTES * 60)},
        )
    return count


def record_lock(login_id: str) -> None:
    """보안총괄에서 볼 수 있게 잠긴 것을 남긴다. 없는 아이디면 남기지 않는다."""
    with connect() as conn:
        conn.execute(
            "INSERT INTO login_locks (account_id)"
            " SELECT account_id FROM login_passwords WHERE login_id = %s",
            (login_id,),
        )


def check_by_password(login_id: str, password: str) -> dict:
    """아이디와 비밀번호로 본인인지 확인하고 계정을 돌려준다.

    회사 로그인(company_login.py)은 다른 방법으로 계정을 찾는다. 그다음의 start_session,
    권한, 로그인한 뒤의 코드는 함께 쓴다.
    """
    count = count_try(login_id)
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
            SELECT p.account_id AS id, p.password_hash,
                   a.role = 'admin' OR s.is_password_on AS is_allowed
            FROM login_passwords p JOIN login_accounts a ON a.id = p.account_id
            CROSS JOIN login_settings s
            WHERE p.login_id = %s AND {}
            """
            ).format(CAN_LOG_IN),
            (login_id,),
        )
        found = cur.fetchone()
    if not check_password(password, found["password_hash"] if found else NOBODY):
        if count == MAX_FAILURES:
            record_lock(login_id)
        raise WRONG
    # NOBODY의 비밀번호는 아무도 모르므로 여기 오면 계정이 있다
    with connect() as conn:
        conn.execute("DELETE FROM login_failures WHERE login_id = %s", (login_id,))
    # 직원은 회사 로그인만 쓴다. 그것이 고장 나도 고칠 수 있게 전체 관리자는 언제나 들어온다
    if not found["is_allowed"]:
        raise HTTPException(403, "회사 계정으로 로그인 필요.")
    return found


def start_session(
    account_id: int, app: App, response: Response, password_hash: str | None = None
) -> Me:
    """본인 확인이 끝난 사람에게 로그인 쿠키를 준다. 어떤 방법으로 확인했든 같다."""
    token = secrets.token_urlsafe(32)
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 확인하는 사이에 계정을 껐거나 비밀번호를 바꿨으면 로그인시키지 않는다
        cur.execute(
            SQL(
                """
                SELECT id, employee_no, name, {} AS role, {}, {},
                       %(seconds)s AS expires_in
                FROM login_accounts a
                WHERE id = %(id)s AND {}
                  AND (%(hash)s::text IS NULL OR EXISTS (
                      SELECT 1 FROM login_passwords
                      WHERE account_id = a.id AND password_hash = %(hash)s))
                FOR SHARE OF a
                """
            ).format(ROLE, PLACE, SCOPE, CAN_LOG_IN),
            {
                "id": account_id,
                "hash": password_hash,
                "seconds": SESSION_HOURS * 3600,
            },
        )
        row = cur.fetchone()
        if row is None:
            raise WRONG
        actor = make_actor(row)
        cur.execute("DELETE FROM login_sessions WHERE expires_at < now()")
        cur.execute(
            "INSERT INTO login_sessions (token_hash, account_id, app, expires_at)"
            " VALUES (%s, %s, %s, now() + make_interval(hours => %s))",
            (token_hash(token), account_id, app, SESSION_HOURS),
        )
    give_cookie(app, token, response)
    return me(actor)


def give_cookie(app: App, token: str, response: Response) -> None:
    response.set_cookie(
        COOKIES[app],
        token,
        max_age=SESSION_HOURS * 3600,
        httponly=True,  # 화면의 자바스크립트가 읽지 못한다
        secure=IS_COOKIE_SECURE,
        samesite="lax",
    )
    response.headers["Cache-Control"] = "no-store"


@router.post("/login", summary="로그인")
def login(body: Login, request: Request, response: Response) -> Me:
    """성공하면 쿠키를 준다. 콘솔 역할이 없는 직원은 내 페이지, 보안 예외 신청, 개발 도구 연결만 쓴다."""
    refuse_other_site(request)
    login_id = body.login_id.strip().lower()
    if "\x00" in login_id:
        raise HTTPException(422, "아이디 확인 필요.")
    found = check_by_password(login_id, body.password.get_secret_value())
    return start_session(found["id"], body.app, response, found["password_hash"])


@router.post("/logout", status_code=204, summary="로그아웃")
def logout(app: App, request: Request, response: Response) -> None:
    refuse_other_site(request)
    if token := request.cookies.get(COOKIES[app]):
        with connect() as conn:
            conn.execute(
                "DELETE FROM login_sessions WHERE token_hash = %s", (token_hash(token),)
            )
    response.delete_cookie(COOKIES[app])


@router.post("/refresh", summary="로그인 시간 늘리기")
def refresh(app: App, request: Request, response: Response) -> Me:
    """남은 시간을 처음 로그인했을 때로 되돌린다. 이미 끝난 로그인은 되살리지 않는다."""
    refuse_other_site(request)
    token = request.cookies.get(COOKIES[app], "")
    with connect() as conn:
        conn.execute(
            "UPDATE login_sessions SET expires_at = now() + make_interval(hours => %s)"
            " WHERE token_hash = %s AND app = %s AND expires_at > now()",
            (SESSION_HOURS, token_hash(token), app),
        )
    actor = find_session(request, app, needs_role=False)
    if actor is None:
        raise HTTPException(401, "로그인이 필요합니다")
    give_cookie(app, token, response)
    return me(actor)


@router.get("/me", summary="지금 로그인한 사람")
def get_me(
    app: App, request: Request, response: Response, needs_role: bool = False
) -> Me:
    """needs_role은 콘솔 화면 서버(nginx)가 관리자용 주소를 열어 줄지 물을 때 쓴다."""
    response.headers["Cache-Control"] = "no-store"
    actor = find_session(request, app, needs_role=False)
    if actor is None:
        raise HTTPException(401, "로그인이 필요합니다")
    if needs_role and not can_open_console(actor):
        raise HTTPException(403, "콘솔 역할 없음. 전체 관리자에게 역할 요청 필요.")
    return me(actor)


@router.get("/me/usage", summary="내가 이번 달 쓴 금액과 한도")
def get_my_usage(app: App, request: Request, response: Response) -> MyUsage | None:
    """로그인한 본인의 것만 보낸다. 팀이 없으면 쓸 수 있는 예산도 없어 null이다."""
    response.headers["Cache-Control"] = "no-store"
    actor = find_session(request, app, needs_role=False)
    if actor is None:
        raise HTTPException(401, "로그인이 필요합니다")
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(EMPLOYEE_USAGE, {"id": actor.account_id, "teams": None})
        row = cur.fetchone()
        if row is None:
            return None
        cur.execute(MY_SERVICES, (actor.account_id,))
        return MyUsage(**row, services=cur.fetchall())
