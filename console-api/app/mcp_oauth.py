"""직원 개인별 MCP OAuth 2.1 (RFC 9728 + RFC 8414 + RFC 7591 DCR + PKCE) 및 개인 토큰 연결 API.

기존 Prism SSO/로그인 세션(find_session)의 account_id를 그대로 사용해
직원 각자가 본인 권한으로 Notion, Linear, Figma, GitHub 등 외부 MCP를 연결하고 해제한다.
"""

from __future__ import annotations

import base64
import hashlib
import os
import re
import secrets
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any
from urllib.parse import urlencode, urlsplit

import httpx2
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from psycopg.rows import dict_row
from pydantic import BaseModel, SecretStr

from app import crypto
from app.auth import find_session, refuse_other_site
from app.db import connect

my_router = APIRouter(prefix="/auth/me/mcp", tags=["내 MCP 연결"])

CHAT_URL = os.environ.get("CHAT_URL", "http://localhost:3000").rstrip("/")
RESOURCE_META_RE = re.compile(r'resource_metadata="([^"]+)"')
SCOPE_RE = re.compile(r'scope="([^"]+)"')
STATE_TTL = timedelta(minutes=10)
DEFAULT_SLACK_USER_SCOPES = (
    "channels:read,channels:history,groups:read,groups:history,"
    "search:read.public,users:read"
)


def _is_slack_oauth(url: str) -> bool:
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    host = (parts.hostname or "").lower()
    return host == "slack.com" or host.endswith(".slack.com")


class MyMcpServer(BaseModel):
    id: int
    name: str
    display_name: str
    description: str
    url: str
    credential_scope: str
    connected: bool
    connected_as: str | None
    expires_at: datetime | None
    updated_at: datetime | None


class PersonalTokenBody(BaseModel):
    token: SecretStr
    connected_as: str | None = None


class OAuthStartResponse(BaseModel):
    authorize_url: str
    state: str


class OAuthCallbackResponse(BaseModel):
    ok: bool
    server_id: int
    server_name: str
    display_name: str


def _my_chat_account(request: Request, response: Response) -> tuple[int, int | None]:
    response.headers["Cache-Control"] = "no-store"
    actor = find_session(request, "chat")
    if actor is None:
        raise HTTPException(401, "로그인이 필요합니다")
    if request.method != "GET":
        refuse_other_site(request)
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT id, team_id, is_active FROM login_accounts WHERE id = %s",
            (actor.account_id,),
        )
        row = cur.fetchone()
    if row is None or not row["is_active"]:
        raise HTTPException(403, "사용 중지된 계정입니다")
    return int(row["id"]), row["team_id"]


ChatAccount = Annotated[tuple[int, int | None], Depends(_my_chat_account)]


def _is_safe_oauth_url(url: object) -> bool:
    if not isinstance(url, str) or not url.strip():
        return False
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    return (
        parts.scheme == "https" and bool(parts.hostname) and not parts.username
    ) or (
        parts.scheme == "http"
        and parts.hostname in {"localhost", "127.0.0.1"}
        and not parts.username
    )


def _pkce_challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def discover_mcp_oauth(mcp_url: str) -> dict[str, Any]:
    """MCP OAuth 2.1 표준(RFC 9728 + RFC 8414)에 따라 인증 서버 메타데이터를 자동 탐색한다."""
    if not _is_safe_oauth_url(mcp_url):
        raise RuntimeError("OAuth 자동 연결은 https:// 주소에서만 지원합니다")

    parts = urlsplit(mcp_url)
    origin = f"{parts.scheme}://{parts.netloc}"

    with httpx2.Client(timeout=10.0, follow_redirects=False) as client:
        # 1. 토큰 없이 MCP 엔드포인트를 호출해 401 WWW-Authenticate 헤더를 확인한다
        probe = client.post(
            mcp_url,
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json, text/event-stream",
            },
            json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
        )
        www_auth = probe.headers.get("www-authenticate", "")
        rm_match = RESOURCE_META_RE.search(www_auth)
        scope_match = SCOPE_RE.search(www_auth)
        rm_url = (
            rm_match.group(1)
            if rm_match
            else f"{origin}/.well-known/oauth-protected-resource"
        )
        if not _is_safe_oauth_url(rm_url):
            raise RuntimeError("OAuth 리소스 메타데이터 주소가 안전하지 않습니다")

        # 2. Protected Resource Metadata (RFC 9728). 미제공 서버(MCP 2025-03-26 규격)는 origin을 인증 서버로 폴백한다
        rm: dict[str, Any] = {}
        auth_server = origin
        rm_resp = client.get(rm_url)
        if rm_resp.status_code == 200:
            rm = rm_resp.json()
            auth_servers = rm.get("authorization_servers") or []
            if auth_servers and _is_safe_oauth_url(auth_servers[0]):
                auth_server = str(auth_servers[0]).rstrip("/")

        # 3. Authorization Server Metadata (RFC 8414 -> OIDC fallback)
        as_meta: dict[str, Any] | None = None
        for suffix in (
            "/.well-known/oauth-authorization-server",
            "/.well-known/openid-configuration",
        ):
            r = client.get(auth_server + suffix)
            if r.status_code == 200:
                as_meta = r.json()
                break
        if as_meta is None:
            raise RuntimeError("OAuth 인증 서버 메타데이터를 읽지 못했습니다")

        auth_ep = as_meta.get("authorization_endpoint")
        token_ep = as_meta.get("token_endpoint")
        reg_ep = as_meta.get("registration_endpoint")
        if not _is_safe_oauth_url(auth_ep) or not _is_safe_oauth_url(token_ep):
            raise RuntimeError(
                "authorization_endpoint 또는 token_endpoint가 올바르지 않습니다"
            )
        if reg_ep is not None and not _is_safe_oauth_url(reg_ep):
            reg_ep = None

        scopes = scope_match.group(1) if scope_match else ""
        if not scopes:
            rm_scopes = (
                rm.get("scopes_supported") or as_meta.get("scopes_supported") or []
            )
            if isinstance(rm_scopes, list) and rm_scopes:
                scopes = " ".join(str(s) for s in rm_scopes[:4])

        return {
            "resource": str(rm.get("resource") or mcp_url),
            "authorization_endpoint": str(auth_ep),
            "token_endpoint": str(token_ep),
            "registration_endpoint": str(reg_ep) if reg_ep else None,
            "scopes": scopes,
        }


def register_dynamic_client(
    registration_endpoint: str, redirect_uri: str
) -> tuple[str, str | None]:
    """RFC 7591 Dynamic Client Registration으로 client_id를 자동 발급받는다."""
    with httpx2.Client(timeout=10.0, follow_redirects=False) as client:
        resp = client.post(
            registration_endpoint,
            json={
                "client_name": "Prism MCP Gateway",
                "redirect_uris": [redirect_uri],
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
                "token_endpoint_auth_method": "none",
            },
        )
        if resp.status_code not in (200, 201):
            raise RuntimeError(
                f"OAuth 클라이언트 자동 등록(DCR) 실패 (HTTP {resp.status_code})"
            )
        data = resp.json()
        client_id = str(data.get("client_id") or "").strip()
        if not client_id:
            raise RuntimeError("DCR 응답에 client_id가 없습니다")
        client_secret = data.get("client_secret")
        return client_id, str(client_secret) if client_secret else None


def exchange_oauth_code(
    *,
    token_endpoint: str,
    code: str,
    redirect_uri: str,
    code_verifier: str,
    client_id: str,
    client_secret: str | None,
    resource_url: str | None,
) -> dict[str, Any]:
    form: dict[str, str] = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": redirect_uri,
        "client_id": client_id,
        "code_verifier": code_verifier,
    }
    if client_secret:
        form["client_secret"] = client_secret
    if resource_url:
        form["resource"] = resource_url

    with httpx2.Client(timeout=15.0, follow_redirects=False) as client:
        resp = client.post(
            token_endpoint,
            data=form,
            headers={"Accept": "application/json"},
        )
        if resp.status_code != 200:
            raise RuntimeError(f"OAuth 토큰 교환 실패 (HTTP {resp.status_code})")
        data = resp.json()
        if data.get("error"):
            err_msg = data.get("error_description") or data.get("error")
            raise RuntimeError(f"OAuth 토큰 발급 거부 ({err_msg})")
        authed_user = (
            data.get("authed_user") if isinstance(data.get("authed_user"), dict) else {}
        )
        access_token = data.get("access_token") or authed_user.get("access_token")
        if not access_token:
            raise RuntimeError("OAuth 응답에 access_token이 없습니다")
        normalized = dict(data)
        normalized["access_token"] = access_token
        if not normalized.get("refresh_token") and authed_user.get("refresh_token"):
            normalized["refresh_token"] = authed_user["refresh_token"]
        if not normalized.get("expires_in") and authed_user.get("expires_in"):
            normalized["expires_in"] = authed_user["expires_in"]
        return normalized


def _require_box():
    if crypto.box is None:
        raise HTTPException(
            503, "마스터 키가 없습니다. .env에 PROVIDER_KEY_SECRET을 설정하세요"
        )
    return crypto.box


def _validate_user_token(raw: str) -> str:
    token = raw.strip()
    if not 1 <= len(token) <= 4000 or not all("!" <= c <= "~" for c in token):
        raise HTTPException(
            422, "토큰에는 빈칸 없이 영문자, 숫자, 기호만 쓸 수 있습니다"
        )
    return token


@my_router.get("/servers", summary="내가 연결할 수 있는 개인 계정 MCP 서버 목록")
def list_my_mcp_servers(account: ChatAccount) -> list[MyMcpServer]:
    account_id, team_id = account
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT s.id, s.name, s.display_name, s.description, s.url, s.credential_scope,
                   (c.id IS NOT NULL) AS connected,
                   c.connected_as, c.expires_at, c.updated_at
            FROM mcp_servers s
            LEFT JOIN mcp_user_credentials c
                   ON c.server_id = s.id AND c.account_id = %(account_id)s
            WHERE s.enabled = true
              AND s.credential_scope IN ('per_user_oauth', 'per_user_token')
              AND EXISTS (
                  SELECT 1 FROM mcp_permissions p
                  WHERE p.server_id = s.id AND p.enabled = true
                    AND (p.team_id IS NULL OR p.team_id = %(team_id)s)
                    AND p.api_key_id IS NULL
              )
            ORDER BY s.id
            """,
            {"account_id": account_id, "team_id": team_id},
        )
        return [MyMcpServer(**row) for row in cur]


@my_router.post(
    "/servers/{server_id}/oauth/start", summary="외부 MCP OAuth 2.1 로그인 시작"
)
def start_mcp_oauth(server_id: int, account: ChatAccount) -> OAuthStartResponse:
    account_id, _ = account
    box = _require_box()

    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT id, name, display_name, url, credential_scope,
                   oauth_client_id, oauth_client_secret, oauth_scopes, enabled
            FROM mcp_servers WHERE id = %s
            """,
            (server_id,),
        )
        srv = cur.fetchone()
    if srv is None or not srv["enabled"]:
        raise HTTPException(404, "사용 가능한 MCP 서버를 찾을 수 없습니다")
    if srv["credential_scope"] != "per_user_oauth":
        raise HTTPException(400, "이 MCP 서버는 OAuth 개인 연결 모드가 아닙니다")

    redirect_uri = f"{CHAT_URL}/api/client/mcp/oauth/callback"

    try:
        meta = discover_mcp_oauth(srv["url"])
    except (httpx2.HTTPError, RuntimeError, ValueError) as err:
        raise HTTPException(502, f"OAuth 탐색 실패: {err}") from None

    client_id = (srv["oauth_client_id"] or "").strip()
    client_secret: str | None = None
    if srv["oauth_client_secret"] is not None:
        try:
            client_secret = crypto.open_key(
                box,
                f"mcp-oauth-secret:{srv['name']}",
                bytes(srv["oauth_client_secret"]),
            )
        except crypto.CannotOpen:
            raise HTTPException(
                503, "저장된 OAuth 클라이언트 시크릿을 풀 수 없습니다"
            ) from None

    if not client_id:
        reg_ep = meta.get("registration_endpoint")
        if not reg_ep:
            raise HTTPException(
                400,
                "이 MCP 서버는 자동 클라이언트 등록(DCR)을 지원하지 않습니다. 콘솔에서 OAuth Client ID를 먼저 등록해 주세요.",
            )
        try:
            client_id, client_secret = register_dynamic_client(reg_ep, redirect_uri)
        except (httpx2.HTTPError, RuntimeError, ValueError) as err:
            raise HTTPException(
                502, f"OAuth 클라이언트 자동 등록 실패: {err}"
            ) from None

    state = secrets.token_urlsafe(24)
    verifier = secrets.token_urlsafe(48)
    sealed_secret = (
        crypto.seal_key(box, f"mcp-oauth-state:{state}", client_secret)
        if client_secret
        else None
    )
    expires_at = datetime.now(UTC) + STATE_TTL

    with connect() as conn:
        conn.execute("DELETE FROM mcp_oauth_states WHERE expires_at < now()")
        conn.execute(
            """
            INSERT INTO mcp_oauth_states (
                state, account_id, server_id, code_verifier, redirect_uri,
                token_endpoint, client_id, encrypted_client_secret, resource_url, expires_at
            ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (
                state,
                account_id,
                server_id,
                verifier,
                redirect_uri,
                meta["token_endpoint"],
                client_id,
                sealed_secret,
                meta["resource"],
                expires_at,
            ),
        )

    raw_scopes = (srv["oauth_scopes"] or "").strip()
    is_slack = _is_slack_oauth(meta["authorization_endpoint"])
    params: dict[str, str] = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "state": state,
        "code_challenge": _pkce_challenge(verifier),
        "code_challenge_method": "S256",
        "resource": meta["resource"],
    }
    if is_slack:
        slack_raw = raw_scopes or DEFAULT_SLACK_USER_SCOPES
        slack_parts = [s.strip() for s in re.split(r"[\s,]+", slack_raw) if s.strip()]
        if slack_parts:
            params["user_scope"] = ",".join(slack_parts)
    else:
        scopes = raw_scopes or meta.get("scopes") or ""
        if scopes:
            params["scope"] = scopes

    sep = "&" if "?" in meta["authorization_endpoint"] else "?"
    return OAuthStartResponse(
        authorize_url=f"{meta['authorization_endpoint']}{sep}{urlencode(params)}",
        state=state,
    )


@my_router.get("/oauth/callback", summary="외부 MCP OAuth 2.1 콜백 처리")
def complete_mcp_oauth(
    account: ChatAccount,
    state: Annotated[str, Query(min_length=8)],
    code: Annotated[str | None, Query()] = None,
    error: Annotated[str | None, Query()] = None,
) -> OAuthCallbackResponse:
    account_id, _ = account
    box = _require_box()

    if error:
        raise HTTPException(
            400, f"외부 서비스에서 연결이 취소되었거나 거부되었습니다 ({error})"
        )
    if not code:
        raise HTTPException(400, "인증 코드(code)가 없습니다")

    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            DELETE FROM mcp_oauth_states
            WHERE state = %s AND account_id = %s AND expires_at > now()
            RETURNING server_id, code_verifier, redirect_uri, token_endpoint,
                      client_id, encrypted_client_secret, resource_url
            """,
            (state, account_id),
        )
        st = cur.fetchone()
        if st is None:
            raise HTTPException(
                400, "만료되었거나 유효하지 않은 OAuth 요청입니다. 다시 연결해 주세요."
            )

        cur.execute(
            "SELECT id, name, display_name FROM mcp_servers WHERE id = %s",
            (st["server_id"],),
        )
        srv = cur.fetchone()
    if srv is None:
        raise HTTPException(404, "MCP 서버를 찾을 수 없습니다")

    client_secret: str | None = None
    if st["encrypted_client_secret"] is not None:
        try:
            client_secret = crypto.open_key(
                box, f"mcp-oauth-state:{state}", bytes(st["encrypted_client_secret"])
            )
        except crypto.CannotOpen:
            client_secret = None

    try:
        token_data = exchange_oauth_code(
            token_endpoint=st["token_endpoint"],
            code=code,
            redirect_uri=st["redirect_uri"],
            code_verifier=st["code_verifier"],
            client_id=st["client_id"],
            client_secret=client_secret,
            resource_url=st["resource_url"],
        )
    except (httpx2.HTTPError, RuntimeError, ValueError) as err:
        raise HTTPException(502, f"토큰 발급 실패: {err}") from None

    access_token = str(token_data["access_token"]).strip()
    refresh_token = str(token_data.get("refresh_token") or "").strip() or None
    expires_in = token_data.get("expires_in")
    expires_at = (
        datetime.now(UTC) + timedelta(seconds=int(expires_in))
        if isinstance(expires_in, (int, float)) and expires_in > 0
        else None
    )

    sealed_access = crypto.seal_key(
        box, f"mcp-user:{srv['name']}:{account_id}", access_token
    )
    sealed_refresh = (
        crypto.seal_key(
            box, f"mcp-user-refresh:{srv['name']}:{account_id}", refresh_token
        )
        if refresh_token
        else None
    )

    team_info = token_data.get("team")
    team_name = (
        str(team_info.get("name") or "").strip() if isinstance(team_info, dict) else ""
    )
    connected_as = f"OAuth ({team_name})" if team_name else "OAuth 연결됨"

    with connect() as conn:
        conn.execute(
            """
            INSERT INTO mcp_user_credentials (
                account_id, server_id, encrypted_access_token, encrypted_refresh_token,
                token_endpoint, oauth_client_id, expires_at, connected_as, updated_at
            ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, now())
            ON CONFLICT (account_id, server_id) DO UPDATE SET
                encrypted_access_token = EXCLUDED.encrypted_access_token,
                encrypted_refresh_token = COALESCE(EXCLUDED.encrypted_refresh_token, mcp_user_credentials.encrypted_refresh_token),
                token_endpoint = EXCLUDED.token_endpoint,
                oauth_client_id = EXCLUDED.oauth_client_id,
                expires_at = EXCLUDED.expires_at,
                connected_as = EXCLUDED.connected_as,
                updated_at = now()
            """,
            (
                account_id,
                srv["id"],
                sealed_access,
                sealed_refresh,
                st["token_endpoint"],
                st["client_id"],
                expires_at,
                connected_as,
            ),
        )

    return OAuthCallbackResponse(
        ok=True,
        server_id=srv["id"],
        server_name=srv["name"],
        display_name=srv["display_name"],
    )


@my_router.put("/servers/{server_id}/token", summary="내 개인 MCP 토큰(PAT) 저장")
def save_my_mcp_token(
    server_id: int, body: PersonalTokenBody, account: ChatAccount
) -> MyMcpServer:
    account_id, _ = account
    box = _require_box()
    raw_token = _validate_user_token(body.token.get_secret_value())
    label = (body.connected_as or "").strip()[:80] or "개인 토큰 연결됨"

    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT id, name, display_name, description, url, credential_scope, enabled
            FROM mcp_servers WHERE id = %s
            """,
            (server_id,),
        )
        srv = cur.fetchone()
        if srv is None or not srv["enabled"]:
            raise HTTPException(404, "사용 가능한 MCP 서버를 찾을 수 없습니다")
        if srv["credential_scope"] not in ("per_user_token", "per_user_oauth"):
            raise HTTPException(400, "공용 MCP 서버에는 개인 토큰을 등록할 수 없습니다")

        sealed = crypto.seal_key(box, f"mcp-user:{srv['name']}:{account_id}", raw_token)
        cur.execute(
            """
            INSERT INTO mcp_user_credentials (
                account_id, server_id, encrypted_access_token, connected_as, updated_at
            ) VALUES (%s, %s, %s, %s, now())
            ON CONFLICT (account_id, server_id) DO UPDATE SET
                encrypted_access_token = EXCLUDED.encrypted_access_token,
                encrypted_refresh_token = NULL,
                expires_at = NULL,
                connected_as = EXCLUDED.connected_as,
                updated_at = now()
            RETURNING updated_at
            """,
            (account_id, server_id, sealed, label),
        )
        updated_at = cur.fetchone()["updated_at"]

    return MyMcpServer(
        id=srv["id"],
        name=srv["name"],
        display_name=srv["display_name"],
        description=srv["description"],
        url=srv["url"],
        credential_scope=srv["credential_scope"],
        connected=True,
        connected_as=label,
        expires_at=None,
        updated_at=updated_at,
    )


@my_router.delete(
    "/servers/{server_id}/credentials", status_code=204, summary="내 MCP 계정 연결 해제"
)
def disconnect_my_mcp(server_id: int, account: ChatAccount) -> None:
    account_id, _ = account
    with connect() as conn:
        conn.execute(
            "DELETE FROM mcp_user_credentials WHERE account_id = %s AND server_id = %s",
            (account_id, server_id),
        )
