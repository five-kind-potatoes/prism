import hashlib
import hmac
import json
import logging
import os
from dataclasses import dataclass, field
from typing import Annotated, Literal, get_args
from urllib.parse import quote

from fastapi import Depends, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from psycopg.rows import dict_row
from psycopg.sql import SQL
from starlette.concurrency import run_in_threadpool

from app.db import connect

# 값이 없으면 서버를 켜지 않는다. 관리자 인증 없이 열리는 일을 막기 위해서다
ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN", "")
if not ADMIN_TOKEN:
    raise RuntimeError("ADMIN_TOKEN 환경 변수가 필요합니다")

App = Literal["console", "chat"]
# 쿠키는 포트를 구분하지 않는다. 이름이 같으면 localhost에서 두 화면의 로그인이 섞인다
COOKIES: dict[str, str] = {
    "console": "prism_console_session",
    "chat": "prism_chat_session",
}

# 콘솔에서 할 수 있는 일. 사람에게는 하나씩 주지 않고 아래 역할로 묶어서 준다
Permission = Literal[
    "budget.view",
    "budget.edit",
    "budget.total",
    "budget.sync",
    "team.edit",
    "model.view",
    "model.edit",
    "provider_key.edit",
    "key.view",
    "key.edit",
    "record.view",
    "stats.view",
    "security.edit",  # 보안총괄을 보고 처리하기
    "security_record.view",  # 보안 처리와 가드레일 변경 기록
    "guardrail.edit",
    "policy.view",
    "policy.edit",
    "action.view",  # 콘솔에서 설정을 바꾼 기록
]
PERMISSIONS: tuple[str, ...] = get_args(Permission)
# 맡은 조직에만 적용하는 권한. 나머지는 회사 전체가 함께 쓰는 설정이라 나눌 수 없다
BY_TEAM = {
    "budget.view",
    "budget.edit",
    "budget.total",  # 조직에 내려 주는 예산. 맡은 조직의 것은 위에서 정하고, 그 아래만 바꾼다
    "key.view",
    "key.edit",
    "record.view",
    "stats.view",
}
# 역할마다 할 수 있는 일. 전체 관리자(admin)는 모두 하고, 일반 사용자(employee)는
# 콘솔에서 내 페이지만 쓴다. 여기 없는 권한은 전체 관리자만 쓴다
ROLES: dict[str, tuple[Permission, ...]] = {
    # 팀장과 본부장. 예산 관리자와 개발자의 일을 함께 하지만, 재무 시스템의 예산은 올리지 못한다
    "org_manager": (
        "budget.view",
        "budget.edit",
        "budget.total",
        "stats.view",
        "key.view",
        "key.edit",
        "record.view",
        "model.view",
    ),
    "budget_manager": (
        "budget.view",
        "budget.edit",
        "budget.total",
        "budget.sync",  # 재무 시스템의 예산 올리기. 회사 전체를 맡은 사람만 받는다
        "stats.view",
    ),
    "developer": ("key.view", "key.edit", "record.view", "model.view"),
    "security_admin": (
        "security.edit",
        "security_record.view",
        "guardrail.edit",
        "policy.view",
        "policy.edit",
        "record.view",
        "key.view",  # 보안총괄에서 확인할 키를 눌러 본다. 교체와 폐기는 하지 못한다
    ),
    # 보기만 한다. 설정을 바꾸는 권한을 넣지 않는다
    "auditor": (
        "action.view",
        "security_record.view",
        "policy.view",
        "record.view",
        "budget.view",
        "stats.view",
    ),
}
# 맡을 조직을 고르지 않고 회사 전체에 적용하는 역할. console_roles.team_id를 비워 둔다
COMPANY_ROLES = {"security_admin", "auditor"}
ANYONE = ""  # 권한을 하나라도 받아 콘솔에 들어온 사람은 모두

# 주소마다 필요한 권한. 여기 없는 주소는 전체 관리자만 쓴다.
# 새 API를 만들고 적는 것을 잊어도 아무나 쓰게 되지는 않는다
NEEDED: dict[tuple[str, str], str] = {
    ("GET", "/teams"): ANYONE,  # 여러 화면에서 팀을 고를 때 쓴다
    ("GET", "/aliases"): ANYONE,
    ("POST", "/router/test"): "model.view",
    ("POST", "/exports"): ANYONE,  # 화면마다 필요한 권한은 app/exports.py가 본다
    ("GET", "/router/logs"): "record.view",
    ("GET", "/router/settings"): "model.view",
    ("PUT", "/router/settings"): "model.edit",
    ("POST", "/teams"): "team.edit",
    ("GET", "/usage"): "budget.view",
    ("GET", "/teams/{team_id}/usage"): "budget.view",
    ("GET", "/teams/{team_id}/usage/users"): "budget.view",
    ("GET", "/budget-alerts"): "budget.view",
    ("GET", "/usage-alerts"): "budget.view",
    ("PATCH", "/teams/{team_id}/limits"): "budget.total",
    ("PUT", "/teams/{team_id}/org-budget"): "budget.total",
    ("GET", "/teams/{team_id}/budget-moves"): "budget.total",
    ("POST", "/teams/{team_id}/budget-moves"): "budget.total",
    ("POST", "/budgets/import"): "budget.sync",
    ("POST", "/budgets/import/preview"): "budget.sync",
    ("GET", "/services"): "budget.view",
    ("PUT", "/teams/{team_id}/services/{service_id}/limit"): "budget.edit",
    ("GET", "/employee-limits"): "budget.view",
    ("PUT", "/teams/{team_id}/employee-limit"): "budget.edit",
    ("PUT", "/teams/{team_id}/employees/{account_id}/limit"): "budget.edit",
    ("GET", "/budget-requests"): "budget.view",
    ("POST", "/teams/{team_id}/budget-requests/{request_id}/approve"): "budget.edit",
    ("POST", "/teams/{team_id}/budget-requests/{request_id}/reject"): "budget.edit",
    ("GET", "/models"): "model.view",
    ("GET", "/aliases/{alias}/fallbacks"): "model.view",
    ("GET", "/providers"): "model.view",
    ("POST", "/models"): "model.edit",
    ("PATCH", "/models/{provider}/{model:path}"): "model.edit",
    ("DELETE", "/models/{provider}/{model:path}"): "model.edit",
    ("PUT", "/aliases/{alias}"): "model.edit",
    ("DELETE", "/aliases/{alias}"): "model.edit",
    ("PUT", "/aliases/{alias}/fallbacks"): "model.edit",
    ("PUT", "/providers/{provider}/key"): "provider_key.edit",
    ("GET", "/security"): "security.edit",
    ("POST", "/security/reviews"): "security.edit",
    ("POST", "/security/reviews/{review_id}/reopen"): "security.edit",
    ("GET", "/security/reviews"): "security_record.view",
    ("GET", "/guardrails/changes"): "security_record.view",
    ("GET", "/security-exceptions"): "security_record.view",
    ("POST", "/security-exceptions/{exception_id}/approve"): "security.edit",
    ("POST", "/security-exceptions/{exception_id}/reject"): "security.edit",
    ("POST", "/security-exceptions/{exception_id}/stop"): "security.edit",
    ("GET", "/guardrails"): "guardrail.edit",
    ("POST", "/guardrails"): "guardrail.edit",
    ("PUT", "/guardrails/{guardrail_id}"): "guardrail.edit",
    ("DELETE", "/guardrails/{guardrail_id}"): "guardrail.edit",
    ("POST", "/guardrails/try"): "guardrail.edit",
    ("POST", "/guardrails/suggest"): "guardrail.edit",
    ("GET", "/guardrails/items"): "guardrail.edit",
    ("POST", "/guardrails/items"): "guardrail.edit",
    ("DELETE", "/guardrails/items"): "guardrail.edit",
    ("PUT", "/guardrails/items/{item_id}"): "guardrail.edit",
    ("GET", "/policies"): "policy.view",
    ("GET", "/policies/applied"): "policy.view",
    ("GET", "/policies/changes"): "policy.view",
    ("GET", "/policies/guardrails"): "policy.view",
    ("POST", "/policies"): "policy.edit",
    ("POST", "/policies/ask"): "policy.edit",
    ("PUT", "/policies/order"): "policy.edit",
    ("PUT", "/policies/{policy_id}"): "policy.edit",
    ("PUT", "/policies/{policy_id}/switch"): "policy.edit",
    ("DELETE", "/policies/{policy_id}"): "policy.edit",
    ("GET", "/company-policy"): "policy.view",
    # 전자결재와 예산·조직 수정은 전체 관리자만 바꾼다. app/company.py가 본다
    ("PUT", "/company-policy"): "policy.edit",
    ("GET", "/admin-actions"): "action.view",
    ("GET", "/keys"): "key.view",
    ("GET", "/teams/{team_id}/keys"): "key.view",
    ("GET", "/key-owners"): "key.edit",
    ("POST", "/teams/{team_id}/keys"): "key.edit",
    ("POST", "/teams/{team_id}/keys/{key_id}/revoke"): "key.edit",
    ("POST", "/teams/{team_id}/keys/{key_id}/rotate"): "key.edit",
    ("PATCH", "/teams/{team_id}/keys/{key_id}/limits"): "key.edit",
    ("PATCH", "/teams/{team_id}/keys/{key_id}/enabled"): "key.edit",
    ("PUT", "/teams/{team_id}/tool-login"): "key.edit",
    ("GET", "/requests"): "record.view",
    ("GET", "/requests/search"): "record.view",
    ("GET", "/requests/{request_id}"): "record.view",
    ("GET", "/stats/usage"): "stats.view",
    # 보안 관리자는 사용량을 볼 수 없으므로 통계 권한과 나눈다
    ("GET", "/stats/security"): "security_record.view",
    ("GET", "/stats/security/requests"): "security_record.view",
    ("GET", "/mcp/presets"): "model.view",
    ("GET", "/mcp/servers"): "model.view",
    ("POST", "/mcp/servers"): "model.edit",
    ("PATCH", "/mcp/servers/{server_id}"): "model.edit",
    ("DELETE", "/mcp/servers/{server_id}"): "model.edit",
    ("POST", "/mcp/servers/{server_id}/sync"): "model.edit",
    ("GET", "/mcp/permissions"): "model.view",
    ("POST", "/mcp/permissions"): "model.edit",
    ("PUT", "/mcp/permissions/{perm_id}"): "model.edit",
    ("DELETE", "/mcp/permissions/{perm_id}"): "model.edit",
    ("GET", "/mcp/logs"): "record.view",
    ("GET", "/mcp/runs"): "record.view",
    ("GET", "/mcp/runs/{run_id}"): "record.view",
}

# 주소에 팀 번호가 없지만, AllowedTeams로 볼 수 있는 팀만 골라 보내는 주소.
# 일부 팀의 권한만 받은 사람은 팀 번호가 있는 주소와 이 주소만 쓴다
FILTERED = {
    "/teams",
    "/usage",
    "/budget-alerts",
    "/usage-alerts",
    "/budget-requests",
    "/services",
    "/employee-limits",
    "/key-owners",
    "/keys",
    "/requests",
    "/requests/search",
    "/requests/{request_id}",
    "/router/logs",
    "/stats/usage",
    "/mcp/logs",
    "/mcp/runs",
    "/mcp/runs/{run_id}",
}

# 설정을 바꾸지 않아 작업 기록에 남기지 않는 주소. 시험 문장에는 개인정보가 있을 수 있다
NOT_RECORDED = {
    ("POST", "/guardrails/try"),
    ("POST", "/policies/ask"),
    ("POST", "/budgets/import/preview"),
    ("POST", "/router/test"),
}

# 권한이 적용되는 팀. None이면 회사 전체다
Teams = set[int] | None

bearer = HTTPBearer(
    auto_error=False, description="관리자 토큰. 사람은 콘솔에서 로그인한다"
)


@dataclass
class Actor:
    """요청을 보낸 사람. 관리자 토큰을 쓴 프로그램이면 사번이 없다."""

    name: str
    employee_no: str | None = None
    account_id: int | None = None
    role: str = "admin"
    team: str | None = None
    position: str | None = None
    expires_in: int = 0  # 로그인이 끝날 때까지 남은 초
    permissions: dict[str, Teams] = field(
        default_factory=lambda: dict.fromkeys(PERMISSIONS)
    )

    def teams_for(self, method: str, path: str) -> Teams:
        """이 주소에서 다룰 수 있는 팀. 하나도 없으면 빈 집합이다."""
        if self.role == "admin":
            return None
        needed = NEEDED.get((method, path))
        if (method, path) == ("GET", "/teams"):
            # 팀 목록에는 예산이 있다. 맡은 조직과 그 아래만 보여준다
            found = [t for name, t in self.permissions.items() if name in BY_TEAM]
            return None if None in found else set().union(*found)
        if needed == ANYONE:
            return None
        return self.permissions.get(needed, set())


# 계정 하나(별명 a)의 역할. 역할을 받지 않은 직원은 employee다
ROLE = SQL(
    """
    CASE WHEN a.role = 'admin' THEN a.role ELSE COALESCE(
        (SELECT min(role) FROM console_roles WHERE account_id = a.id), 'employee') END
    """
)

# 계정 하나(별명 a)의 역할이 닿는 조직. 조직도를 그때그때 따라가므로 새 팀이 생겨도 보인다.
# team_ids는 맡은 조직과 그 아래 모두, below_ids는 그중 위에 맡은 조직이 있는 것
SCOPE = SQL(
    """
    ARRAY(SELECT m.id FROM console_roles r, org_members(r.team_id) m
          WHERE r.account_id = a.id) AS team_ids,
    ARRAY(SELECT m.id FROM console_roles r, org_members(r.team_id) m
          WHERE r.account_id = a.id AND m.id <> r.team_id) AS below_ids,
    -- 맨 위 조직을 모두 맡으면 회사 전체를 맡은 것이다
    NOT EXISTS (
        SELECT 1 FROM teams t WHERE t.parent_id IS NULL AND NOT EXISTS (
            SELECT 1 FROM console_roles r
            WHERE r.account_id = a.id AND r.team_id = t.id)) AS is_whole
    """
)


# 계정 하나(별명 a)의 팀과 직위 이름
PLACE = SQL(
    """
    (SELECT name FROM teams WHERE id = a.team_id) AS team,
    (SELECT name FROM positions WHERE id = a.position_id) AS position
    """
)


# 지금 로그인할 수 있는 계정(login_accounts)인지. 기간을 정한 사용 중지는 마지막 날이
# 지나면 저절로 풀린다. is_active만 보면 풀린 계정도 막히므로 언제나 이것을 쓴다
CAN_LOG_IN = SQL(
    """
    (is_active OR COALESCE(
        suspended_through < (now() AT TIME ZONE 'Asia/Seoul')::date, false))
    """
)


def token_hash(token: str) -> bytes:
    return hashlib.sha256(token.encode()).digest()


def find_session(request: Request, app: App, needs_role: bool = True) -> Actor | None:
    """로그인 쿠키의 주인을 찾는다. 만료됐거나 계정이 꺼졌으면 None이다.

    콘솔은 역할이 없는 직원도 None이다. 그런 직원도 쓰는 주소만 needs_role을 끈다.
    """
    token = request.cookies.get(COOKIES[app])
    if not token:
        return None
    # 역할도 매번 읽는다. 전체 관리자가 역할을 거두면 다음 요청부터 막힌다
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
            SELECT a.id, a.employee_no, a.name, {} AS role, {}, {},
                   ceil(extract(epoch FROM s.expires_at - now()))::int AS expires_in
            FROM login_sessions s JOIN login_accounts a ON a.id = s.account_id
            WHERE s.token_hash = %s AND s.app = %s AND s.expires_at > now()
              AND {}
            """
            ).format(ROLE, PLACE, SCOPE, CAN_LOG_IN),
            (token_hash(token), app),
        )
        row = cur.fetchone()
    if row is None:
        return None
    actor = make_actor(row)
    if app == "console" and needs_role and not can_open_console(actor):
        return None
    return actor


def make_actor(row: dict) -> Actor:
    is_company = row["role"] in COMPANY_ROLES
    teams = None if is_company else set(row["team_ids"])
    below = None if is_company else set(row["below_ids"])
    permissions: dict[str, Teams] = {
        name: (below if name == "budget.total" else teams) if name in BY_TEAM else None
        for name in ROLES.get(row["role"], ())
        if name != "budget.sync" or row["is_whole"]
    }
    if row["role"] == "admin":
        permissions = dict.fromkeys(PERMISSIONS)
    return Actor(
        name=row["name"],
        employee_no=row["employee_no"],
        account_id=row["id"],
        role=row["role"],
        team=row["team"],
        position=row["position"],
        expires_in=row["expires_in"],
        permissions=permissions,
    )


def can_open_console(actor: Actor) -> bool:
    return actor.role == "admin" or bool(actor.permissions)


def refuse_other_site(request: Request) -> None:
    """다른 사이트가 로그인한 사람의 브라우저를 시켜 보낸 요청을 막는다."""
    site = request.headers.get("Sec-Fetch-Site", "none")
    if site not in ("same-origin", "none"):
        raise HTTPException(403, "다른 사이트에서 보낸 요청은 받지 않습니다")


async def read_body(request: Request) -> bytes:
    return await request.body()


def require_admin(
    request: Request,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    body: Annotated[bytes, Depends(read_body)],
) -> None:
    """권한이 있는 사람만 통과시키고, 설정을 바꾸는 요청은 처리하기 전에 기록한다.

    전체 관리자와 관리자 토큰은 모두 쓰고, 직원은 NEEDED에 적힌 권한이 있어야 한다.
    """
    # 헤더를 보냈으면 쿠키는 보지 않는다. 틀린 토큰이 조용히 통과하지 않게 한다
    if "Authorization" in request.headers:
        token = credentials.credentials if credentials else ""
        # ==로 비교하면 걸린 시간으로 토큰을 추측할 수 있어 compare_digest를 쓴다
        is_right = hmac.compare_digest(token.encode(), ADMIN_TOKEN.encode())
        actor = Actor("관리자 토큰") if is_right else None
        message = "관리자 토큰이 올바르지 않습니다"
    else:
        actor = find_session(request, "console")
        message = "콘솔 로그인이 필요합니다"
        if actor:
            refuse_other_site(request)
    if actor is None:
        raise HTTPException(401, message, headers={"WWW-Authenticate": "Bearer"})
    path = request.scope["route"].path
    teams = actor.teams_for(request.method, path)
    if teams is not None:
        team_id = request.path_params.get("team_id")
        if team_id is None:
            # 권한이 팀과 상관없는 사람에게 팀 목록은 빈 목록으로 보낸다
            is_list = request.method == "GET" and path in FILTERED
            is_allowed = is_list and (bool(teams) or path == "/teams")
        else:
            is_allowed = team_id in {str(team) for team in teams}
        if not is_allowed:
            raise HTTPException(403, "이 작업을 할 권한이 없습니다")
    request.state.teams = teams
    request.state.actor = actor
    if request.method != "GET" and (request.method, path) not in NOT_RECORDED:
        request.state.action_id = record_action(request, actor, body)


def allowed_teams(
    request: Request, _: Annotated[None, Depends(require_admin)]
) -> list[int] | None:
    teams = request.state.teams
    return None if teams is None else sorted(teams)


# 목록을 이 팀들로 거른다. None이면 거르지 않는다. 쓰는 주소는 FILTERED에도 적는다
AllowedTeams = Annotated[list[int] | None, Depends(allowed_teams)]


def hide_secrets(value):
    """이름에 key, password, secret, token이 들어간 항목의 값을 가린다."""
    if isinstance(value, list):
        return [hide_secrets(item) for item in value]
    if not isinstance(value, dict):
        return value
    return {
        name: "(가림)"
        if any(word in name.lower() for word in ("key", "password", "secret", "token"))
        else hide_secrets(item)
        for name, item in value.items()
    }


def describe(body: bytes) -> str | None:
    """요청 본문을 기록할 글로 바꾼다. 읽을 수 없거나 너무 길면 남기지 않는다."""
    if not body or len(body) > 10_000:
        return None
    try:
        return json.dumps(hide_secrets(json.loads(body)))
    except (ValueError, RecursionError):
        return None


def record_action(request: Request, actor: Actor, body: bytes) -> int:
    """기록하지 못하면 오류가 나서 설정도 바뀌지 않는다."""
    route = request.scope["route"]
    path = quote(request.scope["path"], errors="replace")
    with connect() as conn:
        return conn.execute(
            """
            INSERT INTO admin_actions
                (employee_no, name, action, method, path, details)
            VALUES (%s, %s, %s, %s, %s, %s) RETURNING id
            """,
            (
                actor.employee_no,
                actor.name,
                route.summary or route.name,
                request.method,
                path[:500],
                describe(body),
            ),
        ).fetchone()[0]


def _save_result(action_id: int, status_code: int) -> None:
    with connect() as conn:
        conn.execute(
            "UPDATE admin_actions SET status_code = %s WHERE id = %s",
            (status_code, action_id),
        )


async def save_action_result(request: Request, call_next):
    """작업 기록에 결과를 덧붙인다. 설정은 이미 바뀌었으므로 실패해도 응답은 보낸다."""
    response = await call_next(request)
    if action_id := getattr(request.state, "action_id", None):
        try:
            await run_in_threadpool(_save_result, action_id, response.status_code)
        except Exception:
            logging.getLogger("uvicorn.error").exception(
                "작업 기록 %s번에 결과를 남기지 못했습니다", action_id
            )
    return response
