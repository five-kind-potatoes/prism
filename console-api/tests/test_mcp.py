"""MCP 게이트웨이 관리 API(서버 등록·암호화·도구 동기화·권한·에이전트 작업 추적) 테스트."""

import os
from contextlib import contextmanager
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app import crypto, mcp, mcp_oauth
from app.db import connect
from app.main import app

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)
SECRET = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="


@pytest.fixture
def box(monkeypatch):
    b = crypto.load_box(SECRET)
    monkeypatch.setattr(crypto, "box", b)
    return b


@pytest.fixture
def conn(monkeypatch):
    c = connect()

    @contextmanager
    def shared():
        yield c

    monkeypatch.setattr(mcp, "connect", shared)
    yield c
    c.rollback()
    c.close()


def test_프리셋에_조사한_기업용_외부_MCP가_모두_포함된다():
    resp = client.get("/mcp/presets")
    assert resp.status_code == 200
    presets = resp.json()
    ids = {p["id"] for p in presets}
    expected = {
        "github",
        "gitlab",
        "linear",
        "figma",
        "context7",
        "notion",
        "notion-remote",
        "atlassian",
        "slack",
        "google-workspace",
        "sentry",
        "datadog",
        "aws",
        "cloudflare",
        "vercel",
        "supabase",
        "postgres",
        "stripe",
        "salesforce",
        "hubspot",
        "zendesk",
        "zapier",
        "ops",
        "custom",
    }
    assert expected.issubset(ids)


def test_서버_등록시_권장_차단_도구로_전사_정책을_함께_생성한다(conn):
    resp = client.post(
        "/mcp/servers",
        json={
            "name": "context7-test",
            "display_name": "Context7 공식 문서 MCP",
            "url": "https://mcp.context7.com/mcp",
            "auth_type": "none",
            "create_default_permission": True,
            "denied_tools": ["dangerous_tool"],
        },
    )
    assert resp.status_code == 201, resp.text
    srv_id = resp.json()["id"]
    perms = client.get(f"/mcp/permissions?server_id={srv_id}").json()
    assert len(perms) == 1
    assert perms[0]["team_id"] is None
    assert perms[0]["denied_tools"] == ["dangerous_tool"]


def test_MCP_서버_등록시_토큰은_암호화되고_응답에_노출되지_않는다(box, conn):
    resp = client.post(
        "/mcp/servers",
        json={
            "name": "github-test",
            "display_name": "GitHub Remote MCP",
            "url": "https://api.githubcopilot.com/mcp/",
            "auth_type": "bearer",
            "token": "github_pat_super_secret",
            "extra_headers": {"X-MCP-Toolsets": "repos,issues"},
        },
    )
    assert resp.status_code == 201, resp.text
    data = resp.json()
    assert data["has_token"] is True
    assert "github_pat_super_secret" not in resp.text

    sealed = conn.execute(
        "SELECT encrypted_token FROM mcp_servers WHERE id = %s", (data["id"],)
    ).fetchone()[0]
    assert b"github_pat_super_secret" not in sealed
    assert (
        crypto.open_key(box, "mcp:github-test", bytes(sealed))
        == "github_pat_super_secret"
    )


def test_MCP_도구_동기화와_권한_정책_CRUD(box, conn, monkeypatch):
    srv = client.post(
        "/mcp/servers",
        json={
            "name": "notion-test",
            "display_name": "Notion MCP",
            "url": "http://notion-mcp:3000/mcp",
            "auth_type": "bearer",
            "token": "prism-notion-local",
        },
    ).json()

    monkeypatch.setattr(
        mcp,
        "fetch_upstream_mcp_tools",
        lambda **kwargs: [
            {
                "name": "API-post-search",
                "description": "페이지 검색",
                "inputSchema": {"type": "object"},
            },
            {
                "name": "API-delete-a-block",
                "description": "블록 삭제",
                "inputSchema": {"type": "object"},
            },
        ],
    )
    synced = client.post(f"/mcp/servers/{srv['id']}/sync")
    assert synced.status_code == 200, synced.text
    tools = synced.json()["cached_tools"]
    assert [t["name"] for t in tools] == ["API-post-search", "API-delete-a-block"]
    assert synced.json()["last_synced_at"] is not None

    # 전사 권한 정책 추가 (삭제 도구 차단)
    perm = client.post(
        "/mcp/permissions",
        json={
            "server_id": srv["id"],
            "allowed_tools": [],
            "denied_tools": ["API-delete-a-block"],
            "enabled": True,
        },
    )
    assert perm.status_code == 201, perm.text
    perm_id = perm.json()["id"]
    assert perm.json()["denied_tools"] == ["API-delete-a-block"]

    updated = client.put(
        f"/mcp/permissions/{perm_id}",
        json={
            "allowed_tools": ["API-post-search"],
            "denied_tools": ["API-delete-a-block"],
        },
    )
    assert updated.status_code == 200
    assert updated.json()["allowed_tools"] == ["API-post-search"]

    assert client.delete(f"/mcp/permissions/{perm_id}").status_code == 204
    assert client.delete(f"/mcp/servers/{srv['id']}").status_code == 204


def test_에이전트_작업_run_id로_LLM과_MCP_로그를_하나로_조회한다(conn):
    team_id = conn.execute(
        "INSERT INTO teams (name) VALUES ('mcp-테스트팀') RETURNING id"
    ).fetchone()[0]
    key_id = conn.execute(
        "INSERT INTO api_keys (team_id, name, key_prefix, key_hash) VALUES (%s, '테스트키', 'prism-test', %s) RETURNING id",
        (team_id, b"\x01" * 32),
    ).fetchone()[0]

    run_id = f"run-test-{uuid4().hex[:8]}"
    conn.execute(
        """
        INSERT INTO request_logs (
            id, team_id, api_key_id, model_alias, provider, provider_model,
            is_streaming, status_code, input_tokens, output_tokens, cost_usd, latency_ms, user_id, run_id
        ) VALUES (%s, %s, %s, 'prism-smart', 'openai', 'gpt-test', false, 200, 120, 40, 0.0025, 310, 'emp-014', %s)
        """,
        (str(uuid4()), team_id, key_id, run_id),
    )
    conn.execute(
        """
        INSERT INTO mcp_call_logs (
            id, run_id, team_id, api_key_id, user_id, server_name, tool_name,
            status, personal_info, latency_ms
        ) VALUES (%s, %s, %s, %s, 'emp-014', 'ops', 'get_order', 'ok', '{"전화번호": 1}'::jsonb, 42)
        """,
        (str(uuid4()), run_id, team_id, key_id),
    )
    conn.execute(
        """
        INSERT INTO mcp_call_logs (
            id, run_id, team_id, api_key_id, user_id, server_name, tool_name,
            status, error_code, latency_ms
        ) VALUES (%s, %s, %s, %s, 'emp-014', 'ops', 'cancel_order', 'blocked_permission', 'tool_not_allowed', 4)
        """,
        (str(uuid4()), run_id, team_id, key_id),
    )

    runs = client.get("/mcp/runs")
    assert runs.status_code == 200, runs.text
    found = [r for r in runs.json() if r["run_id"] == run_id]
    assert len(found) == 1
    assert found[0]["llm_calls"] == 1
    assert found[0]["mcp_calls"] == 2
    assert found[0]["blocked_calls"] == 1
    assert found[0]["masked_calls"] == 1
    assert found[0]["place"]
    logs = client.get("/mcp/logs", params={"run_id": run_id, "limit": 2000}).json()
    assert [log["place"] for log in logs] == [found[0]["place"]] * 2

    detail = client.get(f"/mcp/runs/{run_id}")
    assert detail.status_code == 200
    assert len(detail.json()["events"]) == 3
    assert {e["kind"] for e in detail.json()["events"]} == {"llm", "mcp"}


def test_직원별_OAuth_및_개인_토큰_연결과_해제(box, conn, monkeypatch):
    @contextmanager
    def shared():
        yield conn

    monkeypatch.setattr(mcp_oauth, "connect", shared)

    team_id = conn.execute(
        "INSERT INTO teams (name) VALUES ('oauth-테스트팀') RETURNING id"
    ).fetchone()[0]
    account_id = conn.execute(
        """
        INSERT INTO login_accounts (employee_no, name, role, team_id, is_active)
        VALUES ('emp-oauth-1', '오어스직원', 'employee', %s, true)
        RETURNING id
        """,
        (team_id,),
    ).fetchone()[0]

    # 직원 세션 주입 (기존 Prism SSO/로그인과 동일)
    class _FakeActor:
        def __init__(self, aid: int):
            self.account_id = aid

    monkeypatch.setattr(
        mcp_oauth, "find_session", lambda req, app: _FakeActor(account_id)
    )
    monkeypatch.setattr(mcp_oauth, "refuse_other_site", lambda req: None)

    # 1) per_user_oauth 서버 등록 + 전사 정책
    srv = client.post(
        "/mcp/servers",
        json={
            "name": "notion-oauth-test",
            "display_name": "Notion OAuth",
            "url": "https://mcp.notion.com/mcp",
            "auth_type": "bearer",
            "credential_scope": "per_user_oauth",
            "create_default_permission": True,
        },
    ).json()
    assert srv["credential_scope"] == "per_user_oauth"

    monkeypatch.setattr(
        mcp_oauth,
        "discover_mcp_oauth",
        lambda url: {
            "resource": url,
            "authorization_endpoint": "https://mcp.notion.com/authorize",
            "token_endpoint": "https://mcp.notion.com/token",
            "registration_endpoint": "https://mcp.notion.com/register",
            "scopes": "default",
        },
    )
    monkeypatch.setattr(
        mcp_oauth,
        "register_dynamic_client",
        lambda reg_ep, redir: ("dcr-client-1", None),
    )
    monkeypatch.setattr(
        mcp_oauth,
        "exchange_oauth_code",
        lambda **kwargs: {
            "access_token": "ntn_oauth_access_secret",
            "refresh_token": "ntn_oauth_refresh_secret",
            "expires_in": 3600,
        },
    )

    started = client.post(f"/auth/me/mcp/servers/{srv['id']}/oauth/start")
    assert started.status_code == 200, started.text
    state = started.json()["state"]
    assert "code_challenge=" in started.json()["authorize_url"]

    cb = client.get(f"/auth/me/mcp/oauth/callback?state={state}&code=auth-code-123")
    assert cb.status_code == 200, cb.text
    assert cb.json()["ok"] is True

    # 암호화 저장 확인 (원문 미노출)
    row = conn.execute(
        "SELECT encrypted_access_token, encrypted_refresh_token FROM mcp_user_credentials WHERE account_id = %s AND server_id = %s",
        (account_id, srv["id"]),
    ).fetchone()
    assert b"ntn_oauth_access_secret" not in bytes(row[0])
    assert (
        crypto.open_key(box, f"mcp-user:notion-oauth-test:{account_id}", bytes(row[0]))
        == "ntn_oauth_access_secret"
    )
    assert (
        crypto.open_key(
            box, f"mcp-user-refresh:notion-oauth-test:{account_id}", bytes(row[1])
        )
        == "ntn_oauth_refresh_secret"
    )

    # 내 MCP 서버 목록에서 연결됨 확인 후 해제
    mine = client.get("/auth/me/mcp/servers").json()
    found = [s for s in mine if s["id"] == srv["id"]]
    assert len(found) == 1 and found[0]["connected"] is True

    assert (
        client.delete(f"/auth/me/mcp/servers/{srv['id']}/credentials").status_code
        == 204
    )
    mine2 = client.get("/auth/me/mcp/servers").json()
    found2 = [s for s in mine2 if s["id"] == srv["id"]]
    assert len(found2) == 1 and found2[0]["connected"] is False


def test_slack_oauth_uses_user_scope_and_team_name(box, conn, monkeypatch):
    @contextmanager
    def shared():
        yield conn

    monkeypatch.setattr(mcp_oauth, "connect", shared)

    account_id = conn.execute(
        """
        INSERT INTO login_accounts (employee_no, name, role, is_active)
        VALUES ('emp-slack-oauth', '슬랙테스터', 'employee', true)
        RETURNING id
        """
    ).fetchone()[0]

    class _FakeActor:
        def __init__(self, aid: int):
            self.account_id = aid

    monkeypatch.setattr(
        mcp_oauth, "find_session", lambda req, app: _FakeActor(account_id)
    )
    monkeypatch.setattr(mcp_oauth, "refuse_other_site", lambda req: None)

    created = client.post(
        "/mcp/servers",
        json={
            "name": "slack-oauth-test",
            "display_name": "Slack Remote MCP",
            "url": "https://mcp.slack.com/mcp",
            "auth_type": "bearer",
            "credential_scope": "per_user_oauth",
            "oauth_client_id": "slack-client-id-123",
            "oauth_client_secret": "slack-secret-xyz",
            "oauth_scopes": "channels:read channels:history search:read.public",
            "create_default_permission": True,
        },
    )
    assert created.status_code == 201, created.text
    srv = created.json()

    monkeypatch.setattr(
        mcp_oauth,
        "discover_mcp_oauth",
        lambda url: {
            "resource": "https://mcp.slack.com",
            "authorization_endpoint": "https://slack.com/oauth/v2_user/authorize",
            "token_endpoint": "https://slack.com/api/oauth.v2.user.access",
            "registration_endpoint": None,
            "scopes": "canvases:read canvases:write",
        },
    )
    monkeypatch.setattr(
        mcp_oauth,
        "exchange_oauth_code",
        lambda **kwargs: {
            "ok": True,
            "access_token": "xoxp-slack-user-token-secret",
            "team": {"id": "T123", "name": "정글컴퍼니"},
        },
    )

    started = client.post(f"/auth/me/mcp/servers/{srv['id']}/oauth/start")
    assert started.status_code == 200, started.text
    auth_url = started.json()["authorize_url"]
    assert (
        "user_scope=channels%3Aread%2Cchannels%3Ahistory%2Csearch%3Aread.public"
        in auth_url
    )
    assert "&scope=" not in auth_url

    state = started.json()["state"]
    cb = client.get(f"/auth/me/mcp/oauth/callback?state={state}&code=slack-code-1")
    assert cb.status_code == 200, cb.text

    mine = client.get("/auth/me/mcp/servers").json()
    found = [s for s in mine if s["id"] == srv["id"]]
    assert len(found) == 1
    assert found[0]["connected"] is True
    assert found[0]["connected_as"] == "OAuth (정글컴퍼니)"
