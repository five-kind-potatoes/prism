"""회사 로그인(SSO). 전체 관리자가 콘솔에서 연결하고, 직원은 비밀번호 없이 들어온다.

SSO가 없는 회사는 구글이나 마이크로소프트 로그인을 켠다. 순서는 회사 로그인과 같고,
우리 회사 계정인지는 social_login.py가 가려낸다. 그것도 없는 회사만 직원 비밀번호를 켠다. 전체 관리자는 언제나 비밀번호로 들어온다.
"""

import logging
import os
import re
import secrets
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from psycopg.rows import dict_row
from psycopg.sql import SQL, Identifier
from pydantic import BaseModel, SecretStr, StringConstraints

from app import crypto
from app.auth import CAN_LOG_IN, App, find_session, require_admin, token_hash
from app.db import connect
from app.login import IS_COOKIE_SECURE, start_session
from app.oidc import (
    CompanyLoginError,
    fetch_identity,
    find_server,
    is_url_allowed,
    login_url,
)
from app.social_login import (
    SOCIALS,
    Social,
    company_problem,
    extra_query,
    issuer_of,
    read_person,
)

router = APIRouter(prefix="/auth", tags=["로그인"])
settings_router = APIRouter(
    prefix="/login-settings",
    dependencies=[Depends(require_admin)],
    tags=["로그인 관리"],
)
logger = logging.getLogger("uvicorn.error")

TRY_MINUTES = 10  # 회사 로그인 화면에서 이 안에 돌아와야 한다
Provider = Literal["company", "google", "microsoft"]

# 직원의 브라우저가 여는 두 화면의 주소. 회사에 등록하는 주소라 요청의 Host 헤더를 믿지 않는다
SITES: dict[str, str] = {
    "console": os.environ.get("CONSOLE_URL", "http://localhost:3001").rstrip("/"),
    "chat": os.environ.get("CHAT_URL", "http://localhost:3000").rstrip("/"),
}
API_PATHS = {"console": "/api/auth/company", "chat": "/api/client/company"}
TRY_COOKIES = {"console": "prism_console_try", "chat": "prism_chat_try"}


def address(app: str, name: Literal["start", "callback"]) -> str:
    return f"{SITES[app]}{API_PATHS[app]}/{name}"


Text = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)
]
MatchBy = Literal["email", "employee_no"]


class Methods(BaseModel):
    password: bool
    company: bool
    google: bool
    microsoft: bool


class Connection(BaseModel):
    issuer: Text
    client_id: Text
    # 보내지 않으면 저장한 값을 그대로 쓰고, 빈 글자를 보내면 지운다
    client_secret: SecretStr | None = None
    match_by: MatchBy = "email"
    employee_no_claim: Text = "employee_no"


class SocialConnection(BaseModel):
    client_id: Text
    client_secret: SecretStr | None = None  # 보내지 않으면 저장한 값을 그대로 쓴다
    company: Annotated[
        str, StringConstraints(strip_whitespace=True, to_lower=True, max_length=253)
    ] = ""  # 구글은 회사 도메인, 마이크로소프트는 테넌트 ID
    is_personal_allowed: bool = False  # 개인 Gmail도 받기


class SocialSwitch(BaseModel):
    is_on: bool


class SocialSettings(BaseModel):
    is_on: bool
    client_id: str | None
    has_secret: bool
    company: str | None
    is_personal_allowed: bool
    tested_at: datetime | None
    test_value: str | None
    test_name: str | None


class Settings(BaseModel):
    is_password_on: bool  # 직원의 비밀번호 로그인
    password_count: int  # 비밀번호가 있는 직원 수. 끄면 이만큼 지워진다
    is_company_on: bool
    issuer: str | None
    client_id: str | None
    has_secret: bool  # 원문은 다시 보여주지 않는다
    match_by: str
    employee_no_claim: str
    tested_at: datetime | None
    test_value: str | None
    test_name: str | None  # 시험에서 받은 값으로 찾은 직원
    callback_urls: list[str]  # 회사 로그인에 등록할 주소
    links: dict[str, str]  # 회사 홈페이지에 붙일 주소
    socials: dict[Social, SocialSettings]


class MethodChange(BaseModel):
    is_password_on: bool
    is_company_on: bool


class TestStart(BaseModel):
    url: str


def read_settings(cur, lock: bool = False) -> dict:
    cur.execute("SELECT * FROM login_settings" + (" FOR UPDATE" if lock else ""))
    return cur.fetchone()


def read_connection(cur, provider: str) -> dict:
    """회사 로그인과 구글, 마이크로소프트의 연결 정보를 같은 모양으로 읽는다."""
    if provider == "company":
        row = read_settings(cur)
        return row | {"provider": provider, "is_on": row["is_company_on"]}
    cur.execute("SELECT * FROM social_logins WHERE provider = %s", (provider,))
    row = cur.fetchone()
    issuer = row["client_id"] and issuer_of(provider, row["company"])
    return row | {"issuer": issuer, "match_by": "email"}


def tested_name(cur, row: dict) -> str | None:
    """시험에서 받은 값으로 찾은 직원"""
    if not row["test_value"]:
        return None
    found = find_by_value(cur, row["match_by"], row["test_value"])
    return found and found["name"]


def show_social(cur, provider: str) -> SocialSettings:
    row = read_connection(cur, provider)
    return SocialSettings(
        **row,
        has_secret=row["encrypted_secret"] is not None,
        test_name=tested_name(cur, row),
    )


def show(cur) -> Settings:
    row = read_connection(cur, "company")
    cur.execute(
        "SELECT count(*) AS count FROM login_passwords p"
        " JOIN login_accounts a ON a.id = p.account_id WHERE a.role = 'employee'"
    )
    return Settings(
        **row,
        password_count=cur.fetchone()["count"],
        has_secret=row["encrypted_secret"] is not None,
        test_name=tested_name(cur, row),
        callback_urls=[address(app, "callback") for app in SITES],
        links={app: address(app, "start") for app in SITES},
        socials={name: show_social(cur, name) for name in SOCIALS},
    )


@router.get("/methods", summary="지금 쓸 수 있는 로그인 방식")
def list_methods(response: Response) -> Methods:
    """로그인하기 전에 화면이 읽는다. 연결 정보는 보내지 않는다."""
    response.headers["Cache-Control"] = "no-store"
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        row = read_settings(cur)
        cur.execute("SELECT provider, is_on FROM social_logins")
        socials = {social["provider"]: social["is_on"] for social in cur}
    return Methods(
        password=row["is_password_on"], company=row["is_company_on"], **socials
    )


@settings_router.get("", summary="로그인 관리")
def get_settings() -> Settings:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        return show(cur)


@settings_router.put("/connection", summary="회사 로그인 연결 정보 변경")
def set_connection(body: Connection) -> Settings:
    """바꾸면 회사 로그인을 끈다. 다시 시험해야 켤 수 있다."""
    if not is_url_allowed(body.issuer) or re.search(r"[\s?#]", body.issuer):
        raise HTTPException(422, "로그인 서버 주소는 https만 가능.")
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        before = read_settings(cur, lock=True)
        sealed = before["encrypted_secret"]
        if body.client_secret is not None:
            sealed = seal("company", body.client_secret)
        elif sealed and body.issuer != before["issuer"]:
            # 저장한 비밀 값을 새로 적은 주소로 보내지 않는다
            raise HTTPException(422, "주소 변경 시 클라이언트 시크릿 재입력 필요.")
        cur.execute(
            """
            UPDATE login_settings
            SET issuer = %s, client_id = %s, encrypted_secret = %s, match_by = %s,
                employee_no_claim = %s, tested_at = NULL, test_value = NULL,
                is_company_on = false
            """,
            (
                body.issuer,
                body.client_id,
                sealed,
                body.match_by,
                body.employee_no_claim,
            ),
        )
        # 이전 연결로 회사 로그인 화면에 가 있던 사람은 처음부터 다시 한다
        cur.execute("DELETE FROM company_login_tries WHERE provider = 'company'")
        return show(cur)


@settings_router.put("/methods", summary="로그인 방식 켜고 끄기")
def set_methods(body: MethodChange) -> Settings:
    """직원 비밀번호를 끄면 저장한 직원 비밀번호를 지운다. 전체 관리자 것은 남긴다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        tested_at = read_settings(cur, lock=True)["tested_at"]
        if body.is_company_on and tested_at is None:
            raise HTTPException(409, "연결 시험 통과 후 사용 가능.")
        cur.execute(
            "UPDATE login_settings SET is_password_on = %s, is_company_on = %s",
            (body.is_password_on, body.is_company_on),
        )
        if not body.is_password_on:
            cur.execute(
                "DELETE FROM login_passwords p USING login_accounts a"
                " WHERE a.id = p.account_id AND a.role = 'employee'"
            )
        return show(cur)


@settings_router.post("/test", summary="회사 로그인 연결 시험")
def start_test(request: Request, response: Response) -> TestStart:
    """회사 로그인 화면의 주소를 준다. 실제로 로그인하고 돌아오면 통과다."""
    return begin_test("company", request, response)


@settings_router.put(
    "/socials/{provider}", summary="구글·마이크로소프트 연결 정보 변경"
)
def set_social(provider: Social, body: SocialConnection) -> Settings:
    """바꾸면 그 로그인을 끈다. 다시 시험해야 켤 수 있다."""
    company = body.company.removeprefix("@") or None
    if problem := company_problem(provider, company, body.is_personal_allowed):
        raise HTTPException(422, problem)
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT encrypted_secret FROM social_logins WHERE provider = %s FOR UPDATE",
            (provider,),
        )
        sealed = cur.fetchone()["encrypted_secret"]
        if body.client_secret is not None:
            sealed = seal(provider, body.client_secret)
        if sealed is None:
            raise HTTPException(422, "클라이언트 시크릿 입력 필요.")
        cur.execute(
            """
            UPDATE social_logins
            SET client_id = %s, encrypted_secret = %s, company = %s,
                is_personal_allowed = %s, tested_at = NULL, test_value = NULL,
                is_on = false
            WHERE provider = %s
            """,
            (body.client_id, sealed, company, body.is_personal_allowed, provider),
        )
        cur.execute("DELETE FROM company_login_tries WHERE provider = %s", (provider,))
        return show(cur)


@settings_router.put(
    "/socials/{provider}/switch", summary="구글·마이크로소프트 로그인 켜고 끄기"
)
def switch_social(provider: Social, body: SocialSwitch) -> Settings:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "UPDATE social_logins SET is_on = %s"
            " WHERE provider = %s AND (NOT %s OR tested_at IS NOT NULL)",
            (body.is_on, provider, body.is_on),
        )
        if not cur.rowcount:
            raise HTTPException(409, "연결 시험 통과 후 사용 가능.")
        return show(cur)


@settings_router.post(
    "/socials/{provider}/test", summary="구글·마이크로소프트 연결 시험"
)
def start_social_test(
    provider: Social, request: Request, response: Response
) -> TestStart:
    return begin_test(provider, request, response)


def begin_test(provider: Provider, request: Request, response: Response) -> TestStart:
    tester_id = request.state.actor.account_id
    if tester_id is None:
        raise HTTPException(409, "콘솔 로그인 후 시험 가능.")
    try:
        return TestStart(url=begin("console", provider, response, tester_id))
    except CompanyLoginError as error:
        raise HTTPException(502, str(error)) from error


def secret_name(provider: str) -> str:
    """암호화할 때 함께 넣는 이름"""
    return f"{provider}_login"


def seal(provider: str, sent: SecretStr) -> bytes | None:
    secret = sent.get_secret_value().strip()
    if len(secret) > 1000:
        raise HTTPException(422, "클라이언트 시크릿 길이 초과.")
    if not secret:
        return None
    if crypto.box is None:
        raise HTTPException(
            503, "마스터 키 없음. .env에 PROVIDER_KEY_SECRET 설정 필요."
        )
    return crypto.seal_key(crypto.box, secret_name(provider), secret)


def open_secret(provider: str, sealed: bytes | None) -> str | None:
    if sealed is None:
        return None
    try:
        return crypto.open_key(crypto.box, secret_name(provider), sealed)
    except crypto.CannotOpen as error:
        raise CompanyLoginError("클라이언트 시크릿 확인 실패. 재입력 필요.") from error


def begin(
    app: App, provider: Provider, response: Response, tester_id: int | None = None
) -> str:
    """이번 시도를 적어 두고 로그인 화면의 주소를 만든다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        settings = read_connection(cur, provider)
    if settings["issuer"] is None:
        raise CompanyLoginError("로그인 연결 정보 없음.")
    server = find_server(settings["issuer"])
    state, nonce, verifier = (secrets.token_urlsafe(32) for _ in range(3))
    with connect() as conn:
        conn.execute("DELETE FROM company_login_tries WHERE expires_at < now()")
        conn.execute(
            """
            INSERT INTO company_login_tries
                (state_hash, app, provider, tester_id, nonce, code_verifier, expires_at)
            VALUES (%s, %s, %s, %s, %s, %s, now() + make_interval(mins => %s))
            """,
            (token_hash(state), app, provider, tester_id, nonce, verifier, TRY_MINUTES),
        )
    # 시작한 브라우저로 돌아왔는지 이 쿠키로 확인한다
    response.set_cookie(
        TRY_COOKIES[app],
        state,
        max_age=TRY_MINUTES * 60,
        httponly=True,
        secure=IS_COOKIE_SECURE,
        samesite="lax",
    )
    response.headers["Cache-Control"] = "no-store"
    extra = (
        {}
        if provider == "company"
        else extra_query(provider, settings["company"], settings["is_personal_allowed"])
    )
    return login_url(
        server,
        settings["client_id"],
        address(app, "callback"),
        state,
        nonce,
        verifier,
        extra,
    )


class Refused(Exception):
    """로그인 화면에 보일 까닭. 화면은 code를 보고 안내한다."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def go_back(app: App, error: str | None = None) -> RedirectResponse:
    where = f"/?login_error={error}" if error else "/"
    return RedirectResponse(
        SITES[app] + where, status_code=303, headers={"Cache-Control": "no-store"}
    )


@router.get("/company/start", summary="회사 로그인 시작", response_class=Response)
def start(app: App, provider: Provider = "company") -> Response:
    """회사 홈페이지의 링크가 여는 주소라 다른 사이트에서 와도 받는다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        if not read_connection(cur, provider)["is_on"]:
            return go_back(app, "off")
    response = go_back(app)
    try:
        response.headers["Location"] = begin(app, provider, response)
    except CompanyLoginError as error:
        logger.warning("회사 로그인을 시작하지 못했습니다: %s", error)
        return go_back(app, "failed")
    return response


@router.get("/company/callback", summary="회사 로그인 마침", response_class=Response)
def callback(app: App, request: Request, state: str = "", code: str = "") -> Response:
    """회사가 돌려보낸 직원을 확인하고 로그인 쿠키를 준다."""
    is_test = False
    attempt = None
    try:
        attempt = take_try(app, request, state)
        is_test = attempt["tester_id"] is not None
        if not code:  # 직원이 취소했거나 회사가 거절했다
            raise Refused("cancelled")
        response = go_back(app)
        if is_test:
            finish_test(attempt, request, code)
            response = RedirectResponse(
                f"{SITES[app]}/?login_test=passed", status_code=303
            )
        else:
            finish_login(app, attempt, code, response)
    except Refused as error:
        response = go_back(app, error.code)
    except CompanyLoginError as error:
        logger.warning("회사 로그인을 마치지 못했습니다: %s", error)
        response = go_back(app, error.code if is_test else "failed")
    if is_test:
        where = response.headers["Location"].replace("login_error", "login_test")
        # 콘솔이 시험한 로그인의 설정을 다시 연다
        response.headers["Location"] = f"{where}&login_from={attempt['provider']}"
    response.delete_cookie(TRY_COOKIES[app])
    return response


def take_try(app: App, request: Request, state: str) -> dict:
    """적어 둔 시도를 꺼내며 지운다. 같은 주소를 다시 열어도 로그인되지 않는다."""
    cookie = request.cookies.get(TRY_COOKIES[app], "")
    if not state or not secrets.compare_digest(cookie.encode(), state.encode()):
        raise Refused("expired")
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "DELETE FROM company_login_tries"
            " WHERE state_hash = %s AND app = %s AND expires_at > now() RETURNING *",
            (token_hash(state), app),
        )
        attempt = cur.fetchone()
    if attempt is None:
        raise Refused("expired")
    return attempt


def identify(app: App, attempt: dict, code: str) -> tuple[dict, dict]:
    """회사가 확인한 사람의 정보와, 그때 쓴 연결 정보"""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        settings = read_connection(cur, attempt["provider"])
    if settings["issuer"] is None:
        raise Refused("off")
    is_company = attempt["provider"] == "company"
    claims = fetch_identity(
        find_server(settings["issuer"]),
        settings["client_id"],
        open_secret(attempt["provider"], settings["encrypted_secret"]),
        address(app, "callback"),
        code,
        attempt["nonce"],
        attempt["code_verifier"],
        asks_more=is_company,
    )
    if not is_company:
        claims = read_person(settings, claims)
        if claims is None:
            raise Refused("not_company")
    return claims, settings


def value_to_match(claims: dict, settings: dict) -> str | None:
    """직원을 찾을 이메일이나 사번. 믿을 수 없거나 없으면 None이다."""
    by_email = settings["match_by"] == "email"
    value = claims.get("email" if by_email else settings["employee_no_claim"])
    if by_email and claims.get("email_verified", True) not in (True, "true"):
        return None  # 본인 것인지 회사가 확인하지 않은 이메일
    if isinstance(value, int) and not isinstance(value, bool):
        value = str(value)
    if not isinstance(value, str) or "\x00" in value:
        return None
    return value.strip().lower()[:200] or None


def find_by_value(cur, match_by: str, value: str) -> dict | None:
    column = "email" if match_by == "email" else "employee_no"
    cur.execute(
        SQL("SELECT id, name FROM login_accounts WHERE {} = %s AND {}").format(
            Identifier(column), CAN_LOG_IN
        ),
        (value,),
    )
    return cur.fetchone()


def finish_test(attempt: dict, request: Request, code: str) -> None:
    actor = find_session(request, "console")
    if (
        actor is None
        or actor.role != "admin"
        or actor.account_id != attempt["tester_id"]
    ):
        raise Refused("expired")
    claims, used = identify("console", attempt, code)
    value = value_to_match(claims, used)
    if value is None:
        raise Refused("no_value")
    with connect() as conn:
        if not save_test(conn, value, used):
            raise Refused("expired")


def save_test(conn, value: str, used: dict) -> bool:
    """시험하는 사이에 연결 정보가 바뀌었으면 통과로 적지 않고 False를 준다."""
    if used["provider"] == "company":
        return (
            0
            < conn.execute(
                """
            UPDATE login_settings SET tested_at = now(), test_value = %s
            WHERE issuer = %s AND client_id = %s AND match_by = %s
              AND employee_no_claim = %s AND encrypted_secret IS NOT DISTINCT FROM %s
            """,
                (
                    value,
                    *(used[k] for k in ("issuer", "client_id", "match_by")),
                    used["employee_no_claim"],
                    used["encrypted_secret"],
                ),
            ).rowcount
        )
    names = ("provider", "client_id", "company", "is_personal_allowed")
    return (
        0
        < conn.execute(
            """
        UPDATE social_logins SET tested_at = now(), test_value = %s
        WHERE provider = %s AND client_id = %s AND company IS NOT DISTINCT FROM %s
          AND is_personal_allowed = %s AND encrypted_secret = %s
        """,
            (value, *(used[name] for name in names), used["encrypted_secret"]),
        ).rowcount
    )


def finish_login(app: App, attempt: dict, code: str, response: Response) -> None:
    claims, used = identify(app, attempt, code)
    account_id = find_employee(claims, used)
    try:
        start_session(account_id, app, response)
    except HTTPException as error:
        raise Refused("unknown") from error


def find_employee(claims: dict, used: dict) -> int:
    """회사 계정과 이어진 직원을 찾는다. 처음이면 이메일이나 사번으로 찾아 잇는다."""
    subject = claims["sub"]
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        now = read_connection(cur, used["provider"])
        if not now["is_on"] or now["issuer"] != used["issuer"]:
            raise Refused("off")
        cur.execute(
            "SELECT account_id FROM company_logins WHERE issuer = %s AND subject = %s",
            (used["issuer"], subject),
        )
        if linked := cur.fetchone():
            return linked["account_id"]
        value = value_to_match(claims, used)
        found = value and find_by_value(cur, used["match_by"], value)
        if not found:
            raise Refused("unknown")
        cur.execute(
            "INSERT INTO company_logins (issuer, subject, account_id)"
            " VALUES (%s, %s, %s) ON CONFLICT DO NOTHING",
            (used["issuer"], subject, found["id"]),
        )
        cur.execute(
            "SELECT account_id FROM company_logins WHERE issuer = %s AND subject = %s",
            (used["issuer"], subject),
        )
        linked = cur.fetchone()
    # 이 직원은 이미 다른 회사 계정과 이어져 있다. 관리자가 연결을 끊어야 바꿀 수 있다
    if linked is None:
        raise Refused("other_account")
    return linked["account_id"]
