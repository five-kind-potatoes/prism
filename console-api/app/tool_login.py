"""개발자가 Prism 키 없이 로그인으로 Claude Code와 Codex를 쓴다.

1. 연결 프로그램(prism-setup)이 콘솔의 연결 화면을 연다.
2. 직원이 로그인하고 승인하면 1회용 코드를 그 PC의 프로그램에 돌려준다.
3. 프로그램이 코드를 로그인 토큰(30일)으로 바꾸고, 그것으로 짧은 토큰(1시간)을 받는다.
4. Claude Code와 Codex는 짧은 토큰을 요청에 붙인다. gateway가 요청마다 확인한다.
"""

import base64
import hashlib
import secrets
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Request, Response
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import BaseModel, ConfigDict, Field, SecretStr, StringConstraints

from app.auth import (
    CAN_LOG_IN,
    Actor,
    find_session,
    refuse_other_site,
    require_admin,
    token_hash,
)
from app.db import connect
from app.teams import TEAM_COLUMNS, Name, Team, TeamId

router = APIRouter(prefix="/auth/tools", tags=["개발 도구 로그인"])
team_router = APIRouter(
    dependencies=[Depends(require_admin)], tags=["개발 도구 로그인"]
)

CODE_MINUTES = 2  # 승인하면 프로그램이 바로 가져간다
LOGIN_DAYS = 30
TOKEN_MINUTES = 60
Tool = Literal["claude_code", "codex"]
SERVICES: dict[str, str] = {"claude_code": "Claude Code", "codex": "Codex"}
Secret = Annotated[SecretStr, Field(min_length=20, max_length=200)]
LOGIN_ENDED = HTTPException(
    401, "Prism 로그인이 끝났습니다. 연결 프로그램에서 다시 로그인해 주세요"
)


class Connector(BaseModel):
    name: str
    employee_no: str
    team: str | None
    is_allowed: bool  # 소속 팀이 개발 도구를 로그인으로 쓸 수 있는지


class Approval(BaseModel):
    model_config = ConfigDict(extra="forbid")

    challenge: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{43}$")]
    device_name: Name


class Code(BaseModel):
    code: str


class CodeExchange(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: Secret
    verifier: Secret


class ToolLogin(BaseModel):
    login_token: str  # 연결 프로그램만 보관한다. 다시 볼 수 없다
    expires_at: datetime
    name: str
    team: str


class TokenRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    login_token: Secret
    tool: Tool


class Token(BaseModel):
    token: str
    expires_at: datetime


class Logout(BaseModel):
    model_config = ConfigDict(extra="forbid")

    login_token: Secret


class ConnectedPC(BaseModel):
    id: int
    device_name: str
    created_at: datetime
    last_used_at: datetime  # 마지막으로 토큰을 받은 때
    expires_at: datetime


class Setting(BaseModel):
    model_config = ConfigDict(extra="forbid")

    is_on: bool


def new_token() -> str:
    """Prism 키와 길이가 같다. 그래야 질문에 섞여 들어가도 gateway가 키로 보고 가린다."""
    return "prism-login-" + secrets.token_urlsafe(28)[:37]


def connector(request: Request, response: Response) -> Actor:
    """콘솔에 로그인한 직원. 콘솔 역할이 없어도 된다."""
    response.headers["Cache-Control"] = "no-store"
    actor = find_session(request, "console", needs_role=False)
    if actor is None:
        raise HTTPException(401, "로그인이 필요합니다")
    return actor


Me = Annotated[Actor, Depends(connector)]


def read_account(cur, account_id: int) -> dict:
    """직원의 팀과, 그 팀이 개발 도구를 로그인으로 쓸 수 있는지 읽는다."""
    cur.execute(
        """
        SELECT a.name, a.employee_no, a.team_id, t.name AS team,
               COALESCE(t.allows_tool_login, false) AS is_allowed
        FROM login_accounts a LEFT JOIN teams t ON t.id = a.team_id
        WHERE a.id = %s
        """,
        (account_id,),
    )
    return cur.fetchone()


def refuse_team(account: dict) -> None:
    if not account["is_allowed"]:
        raise HTTPException(
            403,
            "소속 팀은 개발 도구를 로그인으로 쓸 수 없습니다. 관리자에게 문의해 주세요",
        )


@router.get("/me", summary="연결 화면에 보일 직원")
def get_connector(actor: Me) -> Connector:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        return Connector(**read_account(cur, actor.account_id))


@router.post("/approve", status_code=201, summary="이 PC의 연결 승인")
def approve(body: Approval, request: Request, actor: Me) -> Code:
    """화면이 이 코드를 같은 PC에서 기다리는 연결 프로그램에 넘긴다."""
    refuse_other_site(request)
    code = secrets.token_urlsafe(32)
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        refuse_team(read_account(cur, actor.account_id))
        cur.execute("DELETE FROM tool_login_codes WHERE expires_at < now()")
        cur.execute(
            """
            INSERT INTO tool_login_codes
                (code_hash, account_id, challenge, device_name, expires_at)
            VALUES (%s, %s, %s, %s, now() + make_interval(mins => %s))
            """,
            (
                token_hash(code),
                actor.account_id,
                body.challenge,
                body.device_name,
                CODE_MINUTES,
            ),
        )
    return Code(code=code)


@router.post("/login", status_code=201, summary="코드를 로그인 토큰으로 바꾸기")
def exchange(body: CodeExchange, response: Response) -> ToolLogin:
    response.headers["Cache-Control"] = "no-store"
    # 틀린 값으로 시도한 코드도 다시 쓰지 못하게, 확인하기 전에 지운다
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "DELETE FROM tool_login_codes WHERE code_hash = %s RETURNING account_id,"
            " challenge, device_name, expires_at > now() AS is_valid",
            (token_hash(body.code.get_secret_value()),),
        )
        found = cur.fetchone()
    digest = hashlib.sha256(body.verifier.get_secret_value().encode()).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
    if (
        found is None
        or not found["is_valid"]
        or not secrets.compare_digest(challenge, found["challenge"])
    ):
        raise HTTPException(400, "연결 시간이 지났습니다. 다시 로그인해 주세요")
    token = new_token()
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 승인한 뒤에 계정을 중지했으면 로그인시키지 않는다. 중지하는 도중이면 기다린다
        cur.execute(
            SQL("SELECT 1 FROM login_accounts WHERE id = %s AND {} FOR SHARE").format(
                CAN_LOG_IN
            ),
            (found["account_id"],),
        )
        if cur.fetchone() is None:
            raise LOGIN_ENDED
        account = read_account(cur, found["account_id"])
        refuse_team(account)
        cur.execute("DELETE FROM tool_logins WHERE expires_at < now()")
        cur.execute(
            """
            INSERT INTO tool_logins (account_id, token_hash, device_name, expires_at)
            VALUES (%s, %s, %s, now() + make_interval(days => %s)) RETURNING expires_at
            """,
            (found["account_id"], token_hash(token), found["device_name"], LOGIN_DAYS),
        )
        expires_at = cur.fetchone()["expires_at"]
    return ToolLogin(
        login_token=token,
        expires_at=expires_at,
        name=account["name"],
        team=account["team"],
    )


def tool_key(cur, account: dict, tool: Tool) -> int:
    """한도와 사용 기록을 이을 줄. 처음 쓰거나 팀을 옮겼으면 만든다."""
    cur.execute(
        """
        INSERT INTO services (team_id, name) VALUES (%s, %s)
        ON CONFLICT (team_id, name) DO UPDATE SET name = EXCLUDED.name
        RETURNING id
        """,
        (account["team_id"], SERVICES[tool]),
    )
    cur.execute(
        """
        INSERT INTO api_keys
            (team_id, service_id, name, key_prefix, key_hash, account_id, tool)
        VALUES (%s, %s, %s, '로그인', %s, %s, %s)
        ON CONFLICT (account_id, team_id, tool) WHERE tool IS NOT NULL
        DO UPDATE SET service_id = EXCLUDED.service_id
        RETURNING id
        """,
        (
            account["team_id"],
            cur.fetchone()["id"],
            SERVICES[tool],
            secrets.token_bytes(32),  # 원문이 없는 해시라 아무도 이 키를 쓸 수 없다
            account["account_id"],
            tool,
        ),
    )
    return cur.fetchone()["id"]


@router.post("/token", status_code=201, summary="요청에 붙일 짧은 토큰 받기")
def issue_token(body: TokenRequest, response: Response) -> Token:
    """연결 프로그램이 만료될 때마다 부른다. 계정이나 팀이 막히면 여기서 바로 거절한다."""
    response.headers["Cache-Control"] = "no-store"
    token = new_token()
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
                SELECT l.id, l.account_id, {} AS is_active
                FROM tool_logins l JOIN login_accounts a ON a.id = l.account_id
                WHERE l.token_hash = %s AND l.expires_at > now()
                FOR UPDATE OF l
                """
            ).format(CAN_LOG_IN),
            (token_hash(body.login_token.get_secret_value()),),
        )
        login = cur.fetchone()
        if login is None:
            raise LOGIN_ENDED
        if not login["is_active"]:
            raise HTTPException(
                403, "사용이 중지된 계정입니다. 관리자에게 문의해 주세요"
            )
        account = read_account(cur, login["account_id"])
        refuse_team(account)
        key_id = tool_key(cur, account | {"account_id": login["account_id"]}, body.tool)
        cur.execute(
            "DELETE FROM tool_tokens WHERE login_id = %s AND expires_at < now()",
            (login["id"],),
        )
        cur.execute(
            "UPDATE tool_logins SET last_used_at = now() WHERE id = %s", (login["id"],)
        )
        cur.execute(
            """
            INSERT INTO tool_tokens (token_hash, login_id, api_key_id, expires_at)
            SELECT %s, id, %s, LEAST(expires_at, now() + make_interval(mins => %s))
            FROM tool_logins WHERE id = %s RETURNING expires_at
            """,
            (token_hash(token), key_id, TOKEN_MINUTES, login["id"]),
        )
        return Token(token=token, expires_at=cur.fetchone()["expires_at"])


@router.post("/logout", status_code=204, summary="이 PC의 연결 끊기")
def log_out(body: Logout) -> None:
    """받아 둔 짧은 토큰도 함께 지워져 다음 요청부터 거부된다."""
    with connect() as conn:
        conn.execute(
            "DELETE FROM tool_logins WHERE token_hash = %s",
            (token_hash(body.login_token.get_secret_value()),),
        )


@router.get("/logins", summary="내가 연결한 PC")
def list_my_logins(actor: Me) -> list[ConnectedPC]:
    """최근에 쓴 것부터"""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT id, device_name, created_at, last_used_at, expires_at
            FROM tool_logins WHERE account_id = %s AND expires_at > now()
            ORDER BY last_used_at DESC, id DESC
            """,
            (actor.account_id,),
        )
        return [ConnectedPC(**row) for row in cur]


@router.delete("/logins/{login_id}", status_code=204, summary="내 PC 연결 끊기")
def disconnect(
    login_id: Annotated[int, Path(ge=1, le=2**63 - 1)], request: Request, actor: Me
) -> None:
    """잃어버린 PC도 여기서 끊는다. 다음 요청부터 거부된다."""
    refuse_other_site(request)
    with connect() as conn:
        conn.execute(
            "DELETE FROM tool_logins WHERE id = %s AND account_id = %s",
            (login_id, actor.account_id),
        )


@team_router.put(
    "/teams/{team_id}/tool-login", summary="팀의 개발 도구 로그인 켜기, 끄기"
)
def set_team(team_id: TeamId, body: Setting) -> Team:
    """끄면 이 팀 직원의 다음 요청부터 거부한다. 다시 켜면 로그인한 PC는 그대로 쓴다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                "UPDATE teams SET allows_tool_login = %s WHERE id = %s RETURNING {}"
            ).format(TEAM_COLUMNS),
            (body.is_on, team_id),
        )
        row = cur.fetchone()
    if row is None:
        raise HTTPException(404, "팀을 찾을 수 없습니다")
    return Team(**row)
