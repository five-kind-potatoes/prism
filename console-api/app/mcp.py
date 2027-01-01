"""MCP 게이트웨이 서버 등록, 도구 동기화, 접근 권한 정책, 호출 로그 및 에이전트 작업(run_id) 조회 API."""

from __future__ import annotations

import contextlib
import json
import re
from datetime import datetime
from decimal import Decimal
from typing import Annotated, Any, Literal
from uuid import UUID

import httpx2
from fastapi import APIRouter, Depends, HTTPException, Query
from psycopg.errors import ForeignKeyViolation, UniqueViolation
from psycopg.rows import dict_row
from pydantic import BaseModel, Field, SecretStr

from app import crypto
from app.auth import AllowedTeams, require_admin
from app.db import connect

router = APIRouter(
    prefix="/mcp", dependencies=[Depends(require_admin)], tags=["MCP 게이트웨이"]
)

AuthType = Literal["none", "bearer", "header"]
CredentialScope = Literal["shared", "per_user_oauth", "per_user_token"]
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
URL_RE = re.compile(r"^https?://[^\s]+$")
MCP_PROTOCOL_VERSION = "2025-03-26"

PRESETS: list[dict[str, Any]] = [
    # 1. 개발 · 코드 · 디자인
    {
        "id": "github",
        "category": "dev",
        "category_label": "개발·코드",
        "auth_mode": "api_token",
        "name": "github",
        "display_name": "GitHub Remote MCP",
        "description": "GitHub 공식 원격 MCP 서버. 저장소 검색, 이슈·PR 조회/생성, Actions 로그 확인을 지원합니다.",
        "url": "https://api.githubcopilot.com/mcp/",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {"X-MCP-Toolsets": "repos,issues,pull_requests"},
        "recommended_denied_tools": ["delete_file", "merge_pull_request", "push_files"],
        "token_hint": "GitHub Personal Access Token (github_pat_... 또는 ghp_...)",
    },
    {
        "id": "gitlab",
        "category": "dev",
        "category_label": "개발·코드",
        "auth_mode": "api_token",
        "name": "gitlab",
        "display_name": "GitLab MCP",
        "description": "GitLab 프로젝트, 이슈, Merge Request, 파이프라인 조회 및 관리를 지원합니다.",
        "url": "https://gitlab.com/api/v4/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["delete_project", "merge_merge_request"],
        "token_hint": "GitLab Personal / Project Access Token (glpat-...)",
    },
    {
        "id": "linear",
        "category": "dev",
        "category_label": "개발·코드",
        "auth_mode": "api_token",
        "name": "linear",
        "display_name": "Linear MCP",
        "description": "Linear 이슈, 프로젝트, 사이클, 팀 로드맵 조회 및 티켓 생성을 지원합니다.",
        "url": "https://mcp.linear.app/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["delete_issue"],
        "token_hint": "Linear Personal API Key (lin_api_...) 또는 OAuth Bearer 토큰",
    },
    {
        "id": "figma",
        "category": "dev",
        "category_label": "개발·코드",
        "auth_mode": "oauth_or_token",
        "name": "figma",
        "display_name": "Figma MCP",
        "description": "Figma 디자인 파일의 프레임, 컴포넌트, 변수(토큰)를 읽어 UI 코드 구현에 활용합니다.",
        "url": "https://mcp.figma.com/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": [],
        "token_hint": "Figma OAuth Bearer 토큰 또는 Personal Access Token",
    },
    {
        "id": "context7",
        "category": "dev",
        "category_label": "개발·코드",
        "auth_mode": "no_auth",
        "name": "context7",
        "display_name": "Context7 공식 문서 MCP",
        "description": "최신 라이브러리·프레임워크 공식 문서와 코드 예제를 실시간 조회합니다. 토큰 없이 바로 연결됩니다.",
        "url": "https://mcp.context7.com/mcp",
        "auth_type": "none",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": [],
        "token_hint": "무인증으로 바로 동작 (한도 확장 시 Bearer API 키 선택 입력)",
    },
    # 2. 협업 · 지식관리
    {
        "id": "notion",
        "category": "collab",
        "category_label": "협업·지식",
        "auth_mode": "api_token",
        "name": "notion",
        "display_name": "Notion MCP (로컬/자체 호스팅)",
        "description": "NOTION_TOKEN으로 Docker(--profile notion-mcp)에 띄운 Notion Streamable HTTP MCP 서버입니다.",
        "url": "http://notion-mcp:3000/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["API-delete-a-block"],
        "token_hint": "notion-mcp의 AUTH_TOKEN (기본값: prism-notion-local)",
    },
    {
        "id": "notion-remote",
        "category": "collab",
        "category_label": "협업·지식",
        "auth_mode": "oauth_or_token",
        "name": "notion-remote",
        "display_name": "Notion Remote MCP (공식 원격)",
        "description": "Notion 공식 원격 MCP 서버. 사내 위키·회의록·데이터베이스 검색 및 문서 작성을 지원합니다.",
        "url": "https://mcp.notion.com/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["notion-delete-pages", "notion-delete-databases"],
        "token_hint": "Notion Remote MCP OAuth Bearer 토큰",
    },
    {
        "id": "atlassian",
        "category": "collab",
        "category_label": "협업·지식",
        "auth_mode": "oauth_or_token",
        "name": "atlassian",
        "display_name": "Atlassian MCP (Jira · Confluence)",
        "description": "Jira 이슈 조회·생성 및 Confluence 기술 문서·장애 대응 런북 검색을 지원합니다.",
        "url": "https://mcp.atlassian.com/v1/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["deleteJiraIssue", "deleteConfluencePage"],
        "token_hint": "Atlassian Cloud OAuth Bearer 토큰",
    },
    {
        "id": "slack",
        "category": "collab",
        "category_label": "협업·지식",
        "auth_mode": "api_token",
        "name": "slack-real",
        "display_name": "Slack MCP (로컬/자체 호스팅)",
        "description": "SLACK_BOT_TOKEN(xoxb-...)으로 Docker(--profile real-mcp)에 띄운 실제 Slack Streamable HTTP MCP 서버입니다.",
        "url": "http://slack-mcp:8080/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["conversations_add_message"],
        "token_hint": "slack-mcp의 SLACK_MCP_AUTH_TOKEN (기본값: prism-slack-local)",
    },
    {
        "id": "slack-remote",
        "category": "collab",
        "category_label": "협업·지식",
        "auth_mode": "oauth_or_token",
        "name": "slack-remote",
        "display_name": "Slack Remote MCP (공식 원격)",
        "description": "Slack 공식 원격 MCP 서버. OAuth 워크스페이스 승인을 거쳐 채널·스레드 검색과 메시지 전송을 지원합니다.",
        "url": "https://mcp.slack.com/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["slack_post_message", "slack_delete_message"],
        "token_hint": "Slack OAuth Bearer 토큰 (워크스페이스 승인 필요)",
    },
    {
        "id": "google-workspace",
        "category": "collab",
        "category_label": "협업·지식",
        "auth_mode": "oauth_or_token",
        "name": "google-workspace",
        "display_name": "Google Workspace MCP (Gmail·Drive·Calendar)",
        "description": "사내 호스팅 Google Workspace MCP 브릿지를 통해 Gmail·Drive·Calendar를 연결합니다.",
        "url": "http://google-workspace-mcp:8000/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["send_email", "delete_file", "delete_event"],
        "token_hint": "Google Workspace MCP 브릿지 Bearer 토큰",
    },
    # 3. 운영 · 인프라 · DB
    {
        "id": "sentry",
        "category": "infra",
        "category_label": "운영·인프라·DB",
        "auth_mode": "oauth_or_token",
        "name": "sentry",
        "display_name": "Sentry MCP",
        "description": "프로덕션 에러, 스택트레이스, 이슈 검색 및 장애 원인 분석을 지원합니다.",
        "url": "https://mcp.sentry.dev/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": [],
        "token_hint": "Sentry Auth / OAuth Bearer 토큰",
    },
    {
        "id": "datadog",
        "category": "infra",
        "category_label": "운영·인프라·DB",
        "auth_mode": "api_token",
        "name": "datadog",
        "display_name": "Datadog MCP",
        "description": "Datadog 로그, 메트릭, 트레이스, 활성 인시던트 조회를 지원합니다.",
        "url": "https://mcp.datadoghq.com/api/unstable/mcp-server/mcp",
        "auth_type": "header",
        "auth_header_name": "DD-API-KEY",
        "extra_headers": {"DD-APPLICATION-KEY": "<YOUR_DD_APP_KEY>"},
        "recommended_denied_tools": [],
        "token_hint": "Datadog API Key (추가 헤더에 DD-APPLICATION-KEY 입력)",
    },
    {
        "id": "aws",
        "category": "infra",
        "category_label": "운영·인프라·DB",
        "auth_mode": "no_auth",
        "name": "aws",
        "display_name": "AWS Knowledge MCP",
        "description": "AWS 공식 문서, 아키텍처 가이드, 리전별 서비스 정보를 실시간 조회합니다. 토큰 없이 바로 연결됩니다.",
        "url": "https://knowledge-mcp.global.api.aws",
        "auth_type": "none",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": [],
        "token_hint": "무인증으로 바로 동작합니다",
    },
    {
        "id": "cloudflare",
        "category": "infra",
        "category_label": "운영·인프라·DB",
        "auth_mode": "no_auth",
        "name": "cloudflare",
        "display_name": "Cloudflare Docs MCP",
        "description": "Cloudflare Workers·R2·KV·Zero Trust 공식 문서를 조회합니다. (리소스 관리용은 bindings.mcp.cloudflare.com/mcp)",
        "url": "https://docs.mcp.cloudflare.com/mcp",
        "auth_type": "none",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": [],
        "token_hint": "문서 MCP는 무인증 (관리용 원격 MCP 변경 시 Bearer 토큰 입력)",
    },
    {
        "id": "vercel",
        "category": "infra",
        "category_label": "운영·인프라·DB",
        "auth_mode": "api_token",
        "name": "vercel",
        "display_name": "Vercel MCP",
        "description": "Vercel 프로젝트, 배포 로그, 프리뷰 상태, 웹 분석 조회를 지원합니다.",
        "url": "https://mcp.vercel.com",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["delete_deployment", "delete_project"],
        "token_hint": "Vercel Access Token 또는 OAuth Bearer 토큰",
    },
    {
        "id": "supabase",
        "category": "infra",
        "category_label": "운영·인프라·DB",
        "auth_mode": "oauth_or_token",
        "name": "supabase",
        "display_name": "Supabase MCP",
        "description": "Supabase Postgres 스키마 조회, SQL 실행, 로그·문서 조회를 지원합니다.",
        "url": "https://mcp.supabase.com/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["apply_migration", "execute_sql"],
        "token_hint": "Supabase Access Token (sbp_...) 또는 OAuth Bearer 토큰",
    },
    {
        "id": "postgres",
        "category": "infra",
        "category_label": "운영·인프라·DB",
        "auth_mode": "api_token",
        "name": "postgres",
        "display_name": "PostgreSQL 사내 DB MCP (읽기 전용)",
        "description": "사내 내부망에 띄운 읽기 전용 PostgreSQL/Snowflake MCP 서버를 연결합니다.",
        "url": "http://postgres-mcp:8000/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["execute_write_sql", "drop_table"],
        "token_hint": "사내 DB MCP 서버 Bearer 토큰",
    },
    # 4. CS · 영업 · 재무
    {
        "id": "stripe",
        "category": "biz",
        "category_label": "CS·영업·재무",
        "auth_mode": "api_token",
        "name": "stripe",
        "display_name": "Stripe MCP",
        "description": "결제, 구독, 고객, 인보이스, 매출 지표 조회를 지원합니다. 읽기 전용 Restricted Key 사용을 권장합니다.",
        "url": "https://mcp.stripe.com",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["create_refund", "cancel_subscription"],
        "token_hint": "Stripe Restricted API Key (rk_live_... 또는 rk_test_...)",
    },
    {
        "id": "salesforce",
        "category": "biz",
        "category_label": "CS·영업·재무",
        "auth_mode": "oauth_or_token",
        "name": "salesforce",
        "display_name": "Salesforce MCP",
        "description": "고객사 계정, 영업 기회, 케이스 이력 조회 등 CRM 연동을 지원합니다.",
        "url": "https://api.salesforce.com/platform/mcp/v1-beta.2/hosted",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["delete_record"],
        "token_hint": "Salesforce OAuth Bearer 토큰",
    },
    {
        "id": "hubspot",
        "category": "biz",
        "category_label": "CS·영업·재무",
        "auth_mode": "api_token",
        "name": "hubspot",
        "display_name": "HubSpot MCP",
        "description": "HubSpot 연락처, 딜 파이프라인, 마케팅·CS 티켓 조회를 지원합니다.",
        "url": "https://mcp.hubspot.com",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["delete_contact", "delete_deal"],
        "token_hint": "HubSpot Private App Token 또는 OAuth Bearer 토큰",
    },
    {
        "id": "zendesk",
        "category": "biz",
        "category_label": "CS·영업·재무",
        "auth_mode": "oauth_or_token",
        "name": "zendesk",
        "display_name": "Zendesk MCP",
        "description": "Zendesk 고객 문의 티켓 조회, 헬프센터 문서 검색, 답변 초안 작성을 지원합니다.",
        "url": "https://your-subdomain.zendesk.com/api/v2/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["delete_ticket", "send_public_reply"],
        "token_hint": "Zendesk OAuth Bearer / API 토큰 (주소에 사내 서브도메인 입력)",
    },
    {
        "id": "zapier",
        "category": "biz",
        "category_label": "CS·영업·재무",
        "auth_mode": "api_token",
        "name": "zapier",
        "display_name": "Zapier MCP",
        "description": "Zapier에 연결된 수천 개 SaaS 액션을 단일 Streamable HTTP MCP로 호출합니다.",
        "url": "https://mcp.zapier.com/api/mcp/mcp",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": [],
        "token_hint": "Zapier MCP Secret Bearer 토큰",
    },
    # 5. 시연 · 직접 입력
    {
        "id": "ops",
        "category": "internal",
        "category_label": "시연·직접입력",
        "auth_mode": "no_auth",
        "name": "ops",
        "display_name": "사내 CS·주문 MCP (시연용)",
        "description": "고객 문의 메일·주문 조회·규정 검색·답장 초안 저장을 제공하는 로컬 테스트 MCP 서버(fake-mcp).",
        "url": "http://fake-mcp:8000/mcp",
        "auth_type": "none",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": ["cancel_order", "send_email"],
        "token_hint": "인증 토큰이 필요하지 않습니다",
    },
    {
        "id": "custom",
        "category": "internal",
        "category_label": "시연·직접입력",
        "auth_mode": "api_token",
        "name": "",
        "display_name": "",
        "description": "Streamable HTTP(JSON-RPC 2.0)를 지원하는 사내 또는 외부 MCP 서버를 직접 등록합니다.",
        "url": "https://",
        "auth_type": "bearer",
        "auth_header_name": "Authorization",
        "extra_headers": {},
        "recommended_denied_tools": [],
        "token_hint": "업스트림 MCP 서버가 요구하는 Bearer 토큰 또는 API 키",
    },
]


class McpToolSummary(BaseModel):
    name: str
    description: str = ""
    inputSchema: dict[str, Any] | None = None


class McpServer(BaseModel):
    id: int
    name: str
    display_name: str
    description: str
    url: str
    auth_type: AuthType
    auth_header_name: str
    has_token: bool
    credential_scope: CredentialScope = "shared"
    oauth_client_id: str | None = None
    has_oauth_secret: bool = False
    oauth_scopes: str = ""
    extra_headers: dict[str, str]
    enabled: bool
    timeout_ms: int
    cached_tools: list[dict[str, Any]]
    last_synced_at: datetime | None
    last_sync_error: str | None
    created_at: datetime
    updated_at: datetime


class NewMcpServer(BaseModel):
    name: str
    display_name: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=500)
    url: str
    auth_type: AuthType = "none"
    auth_header_name: str = Field(default="Authorization", max_length=80)
    token: SecretStr | None = None
    credential_scope: CredentialScope = "shared"
    oauth_client_id: str | None = Field(default=None, max_length=200)
    oauth_client_secret: SecretStr | None = None
    oauth_scopes: str = Field(default="", max_length=400)
    extra_headers: dict[str, str] = Field(default_factory=dict)
    enabled: bool = True
    timeout_ms: int = Field(default=30000, ge=1000, le=120000)
    create_default_permission: bool = False
    denied_tools: list[str] = Field(default_factory=list)


class UpdateMcpServer(BaseModel):
    display_name: str | None = Field(default=None, min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=500)
    url: str | None = None
    auth_type: AuthType | None = None
    auth_header_name: str | None = Field(default=None, max_length=80)
    token: SecretStr | None = None
    clear_token: bool = False
    credential_scope: CredentialScope | None = None
    oauth_client_id: str | None = Field(default=None, max_length=200)
    oauth_client_secret: SecretStr | None = None
    oauth_scopes: str | None = Field(default=None, max_length=400)
    extra_headers: dict[str, str] | None = None
    enabled: bool | None = None
    timeout_ms: int | None = Field(default=None, ge=1000, le=120000)


class McpPermission(BaseModel):
    id: int
    server_id: int
    server_name: str
    server_display_name: str
    team_id: int | None
    team_name: str | None
    api_key_id: int | None
    api_key_name: str | None
    allowed_tools: list[str]
    denied_tools: list[str]
    enabled: bool
    created_at: datetime
    updated_at: datetime


class NewMcpPermission(BaseModel):
    server_id: int = Field(ge=1)
    team_id: int | None = Field(default=None, ge=1)
    api_key_id: int | None = Field(default=None, ge=1)
    allowed_tools: list[str] = Field(default_factory=list)
    denied_tools: list[str] = Field(default_factory=list)
    enabled: bool = True


class UpdateMcpPermission(BaseModel):
    allowed_tools: list[str] | None = None
    denied_tools: list[str] | None = None
    enabled: bool | None = None


class McpCallLog(BaseModel):
    id: UUID
    run_id: str | None
    team: str
    place: str  # 직원이 지금 속한 부서. 직원을 모르면 돈을 낸 팀
    service: str
    user_id: str | None
    employee: str | None
    server_id: int | None
    server_name: str
    tool_name: str
    status: str
    error_code: str | None
    personal_info: dict[str, int] | None
    logged_info: dict[str, int] | None
    latency_ms: int
    created_at: datetime


class AgentRunSummary(BaseModel):
    run_id: str
    team: str
    place: str  # 직원이 지금 속한 부서. 직원을 모르면 돈을 낸 팀
    user_id: str | None
    employee: str | None
    llm_calls: int
    mcp_calls: int
    blocked_calls: int
    masked_calls: int
    total_cost_usd: Decimal
    started_at: datetime
    finished_at: datetime


class AgentRunEvent(BaseModel):
    kind: Literal["llm", "mcp"]
    id: UUID
    created_at: datetime
    latency_ms: int
    status: str
    error_code: str | None = None
    personal_info: dict[str, int] | None = None
    # LLM 항목
    model_alias: str | None = None
    provider_model: str | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    cost_usd: Decimal | None = None
    # MCP 항목
    server_name: str | None = None
    tool_name: str | None = None


class AgentRunDetail(BaseModel):
    summary: AgentRunSummary
    events: list[AgentRunEvent]


def _validate_token(raw: str) -> str:
    token = raw.strip()
    if not 1 <= len(token) <= 2000 or not all("!" <= c <= "~" for c in token):
        raise HTTPException(
            422, "토큰에는 빈칸 없이 영문자, 숫자, 기호만 쓸 수 있습니다"
        )
    return token


def _validate_extra_headers(headers: dict[str, str]) -> dict[str, str]:
    clean: dict[str, str] = {}
    for k, v in headers.items():
        key = k.strip()
        val = v.strip()
        if not key:
            continue
        if len(key) > 80 or len(val) > 500 or any(ord(c) < 32 for c in key + val):
            raise HTTPException(422, f"올바르지 않은 헤더입니다: {key}")
        if key.lower() in {"authorization", "host", "content-length"}:
            raise HTTPException(422, f"'{key}' 헤더는 extra_headers에 넣을 수 없습니다")
        clean[key] = val
    return clean


def _clean_tools(items: list[str]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for item in items:
        t = item.strip()
        if not t or t in seen:
            continue
        if len(t) > 120 or any(ord(c) < 32 for c in t):
            raise HTTPException(422, f"올바르지 않은 도구 이름입니다: {t}")
        seen.add(t)
        out.append(t)
    return out


def _seal_mcp_token(server_name: str, token: str) -> bytes:
    if crypto.box is None:
        raise HTTPException(
            503, "마스터 키가 없습니다. .env에 PROVIDER_KEY_SECRET을 넣으세요"
        )
    return crypto.seal_key(crypto.box, f"mcp:{server_name}", token)


def _server_row_sql(where: str = "") -> str:
    return f"""
        SELECT id, name, display_name, description, url, auth_type, auth_header_name,
               encrypted_token IS NOT NULL AS has_token,
               credential_scope, oauth_client_id,
               oauth_client_secret IS NOT NULL AS has_oauth_secret, oauth_scopes,
               extra_headers, enabled, timeout_ms, cached_tools,
               last_synced_at, last_sync_error, created_at, updated_at
        FROM mcp_servers
        {where}
    """


def _parse_mcp_sse(text: str, want_id: int) -> dict[str, Any]:
    data_lines: list[str] = []
    last_msg: dict[str, Any] | None = None

    def flush() -> dict[str, Any] | None:
        nonlocal last_msg
        if not data_lines:
            return None
        joined = "\n".join(data_lines).strip()
        data_lines.clear()
        if not joined:
            return None
        try:
            msg = json.loads(joined)
        except json.JSONDecodeError:
            return None
        if not isinstance(msg, dict) or "id" not in msg:
            return None
        last_msg = msg
        if msg.get("id") == want_id:
            return msg
        return None

    for raw_line in text.splitlines():
        line = raw_line.rstrip("\r")
        if line == "":
            matched = flush()
            if matched is not None:
                return matched
            continue
        if line.startswith("data:"):
            data_lines.append(line[5:].strip())
    matched = flush()
    if matched is not None:
        return matched
    if last_msg is not None:
        return last_msg
    raise ValueError("SSE 응답에서 JSON-RPC 결과를 찾지 못했습니다")


def fetch_upstream_mcp_tools(
    url: str,
    auth_type: str,
    auth_header_name: str,
    token: str | None,
    extra_headers: dict[str, str],
    timeout_ms: int,
) -> list[dict[str, Any]]:
    """Streamable HTTP(JSON/SSE + Mcp-Session-Id)로 업스트림 MCP 서버의 도구 목록을 가져온다."""
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
        **extra_headers,
    }
    if auth_type == "bearer" and token:
        headers["Authorization"] = f"Bearer {token}"
    elif auth_type == "header" and token and auth_header_name.strip():
        headers[auth_header_name.strip()] = token

    timeout = max(1.0, min(timeout_ms / 1000.0, 120.0))

    def parse_response(resp: httpx2.Response, req_id: int) -> dict[str, Any]:
        if resp.status_code < 200 or resp.status_code >= 300:
            raise RuntimeError(f"HTTP {resp.status_code}")
        ct = resp.headers.get("content-type", "").lower()
        if "text/event-stream" in ct:
            return _parse_mcp_sse(resp.text, req_id)
        return resp.json()

    with httpx2.Client(timeout=timeout, follow_redirects=False) as client:
        init_resp = client.post(
            url,
            headers=headers,
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "prism-console-sync", "version": "1.0.0"},
                },
            },
        )
        init_data = parse_response(init_resp, 1)
        if init_data.get("error"):
            raise RuntimeError(
                str(init_data["error"].get("message", "initialize 오류"))
            )

        session_id = init_resp.headers.get("mcp-session-id")
        if session_id:
            headers["Mcp-Session-Id"] = session_id

        # 표준 핸드셰이크 마무리 알림 (일부 서버는 202/204 반환)
        with contextlib.suppress(httpx2.HTTPError):
            client.post(
                url,
                headers=headers,
                json={"jsonrpc": "2.0", "method": "notifications/initialized"},
            )

        list_resp = client.post(
            url,
            headers=headers,
            json={"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
        )
        list_data = parse_response(list_resp, 2)
        if list_data.get("error"):
            raise RuntimeError(
                str(list_data["error"].get("message", "tools/list 오류"))
            )

        raw_tools = (list_data.get("result") or {}).get("tools") or []
        tools: list[dict[str, Any]] = []
        for item in raw_tools:
            if not isinstance(item, dict) or not item.get("name"):
                continue
            tools.append(
                {
                    "name": str(item["name"]),
                    "description": str(item.get("description") or ""),
                    "inputSchema": item.get("inputSchema"),
                }
            )
        return tools


@router.get("/presets", summary="자주 쓰는 MCP 서버 프리셋 (GitHub, Notion, 시연용)")
def list_presets() -> list[dict[str, Any]]:
    return PRESETS


@router.get("/servers", summary="등록된 MCP 서버 목록")
def list_servers() -> list[McpServer]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(_server_row_sql("ORDER BY id"))
        return [McpServer(**row) for row in cur]


@router.post("/servers", status_code=201, summary="MCP 서버 등록")
def create_server(body: NewMcpServer) -> McpServer:
    name = body.name.strip().lower()
    if not NAME_RE.match(name):
        raise HTTPException(
            422,
            "서버 이름은 영문 소문자·숫자로 시작하고 소문자·숫자·-·_만 48자까지 쓸 수 있습니다",
        )
    url = body.url.strip()
    if not URL_RE.match(url):
        raise HTTPException(422, "서버 주소는 http:// 또는 https://로 시작해야 합니다")
    extra_headers = _validate_extra_headers(body.extra_headers)
    auth_header = body.auth_header_name.strip() or "Authorization"

    sealed: bytes | None = None
    if (
        body.credential_scope == "shared"
        and body.auth_type != "none"
        and body.token is not None
    ):
        raw_tok = body.token.get_secret_value().strip()
        if raw_tok:
            sealed = _seal_mcp_token(name, _validate_token(raw_tok))
    sealed_oauth_secret: bytes | None = None
    if body.oauth_client_secret is not None:
        raw_sec = body.oauth_client_secret.get_secret_value().strip()
        if raw_sec:
            if crypto.box is None:
                raise HTTPException(
                    503, "마스터 키가 없습니다. .env에 PROVIDER_KEY_SECRET을 넣으세요"
                )
            sealed_oauth_secret = crypto.seal_key(
                crypto.box, f"mcp-oauth-secret:{name}", _validate_token(raw_sec)
            )
    auth_type = body.auth_type
    if (
        body.credential_scope in ("per_user_oauth", "per_user_token")
        and auth_type == "none"
    ):
        auth_type = "bearer"

    try:
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                INSERT INTO mcp_servers (
                    name, display_name, description, url,
                    auth_type, auth_header_name, encrypted_token,
                    credential_scope, oauth_client_id, oauth_client_secret, oauth_scopes,
                    extra_headers, enabled, timeout_ms
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s, %s)
                RETURNING id, name, display_name, description, url, auth_type, auth_header_name,
                          encrypted_token IS NOT NULL AS has_token,
                          credential_scope, oauth_client_id,
                          oauth_client_secret IS NOT NULL AS has_oauth_secret, oauth_scopes,
                          extra_headers, enabled, timeout_ms, cached_tools,
                          last_synced_at, last_sync_error, created_at, updated_at
                """,
                (
                    name,
                    body.display_name.strip(),
                    body.description.strip(),
                    url,
                    auth_type,
                    auth_header,
                    sealed,
                    body.credential_scope,
                    (body.oauth_client_id or "").strip() or None,
                    sealed_oauth_secret,
                    body.oauth_scopes.strip(),
                    json.dumps(extra_headers),
                    body.enabled,
                    body.timeout_ms,
                ),
            )
            row = cur.fetchone()
            if body.create_default_permission:
                cur.execute(
                    """
                    INSERT INTO mcp_permissions (server_id, team_id, api_key_id, allowed_tools, denied_tools, enabled)
                    VALUES (%s, NULL, NULL, %s, %s, true)
                    """,
                    (row["id"], [], _clean_tools(body.denied_tools)),
                )
            return McpServer(**row)
    except UniqueViolation:
        raise HTTPException(409, f"이미 등록된 MCP 서버 이름입니다: {name}") from None


@router.patch("/servers/{server_id}", summary="MCP 서버 수정")
def update_server(server_id: int, body: UpdateMcpServer) -> McpServer:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT id, name, auth_type, encrypted_token FROM mcp_servers WHERE id = %s",
            (server_id,),
        )
        existing = cur.fetchone()
        if existing is None:
            raise HTTPException(404, "MCP 서버를 찾을 수 없습니다")

        updates: list[str] = ["updated_at = now()"]
        params: list[Any] = []
        if body.display_name is not None:
            updates.append("display_name = %s")
            params.append(body.display_name.strip())
        if body.description is not None:
            updates.append("description = %s")
            params.append(body.description.strip())
        if body.url is not None:
            url = body.url.strip()
            if not URL_RE.match(url):
                raise HTTPException(
                    422, "서버 주소는 http:// 또는 https://로 시작해야 합니다"
                )
            updates.append("url = %s")
            params.append(url)
        next_auth = body.auth_type or existing["auth_type"]
        if body.auth_type is not None:
            updates.append("auth_type = %s")
            params.append(body.auth_type)
        if body.auth_header_name is not None:
            updates.append("auth_header_name = %s")
            params.append(body.auth_header_name.strip() or "Authorization")
        if body.clear_token or next_auth == "none":
            updates.append("encrypted_token = NULL")
        elif body.token is not None:
            raw_tok = body.token.get_secret_value().strip()
            if raw_tok:
                updates.append("encrypted_token = %s")
                params.append(
                    _seal_mcp_token(existing["name"], _validate_token(raw_tok))
                )
        if body.credential_scope is not None:
            updates.append("credential_scope = %s")
            params.append(body.credential_scope)
        if body.oauth_client_id is not None:
            updates.append("oauth_client_id = %s")
            params.append(body.oauth_client_id.strip() or None)
        if body.oauth_client_secret is not None:
            raw_sec = body.oauth_client_secret.get_secret_value().strip()
            if raw_sec:
                if crypto.box is None:
                    raise HTTPException(
                        503,
                        "마스터 키가 없습니다. .env에 PROVIDER_KEY_SECRET을 넣으세요",
                    )
                updates.append("oauth_client_secret = %s")
                params.append(
                    crypto.seal_key(
                        crypto.box,
                        f"mcp-oauth-secret:{existing['name']}",
                        _validate_token(raw_sec),
                    )
                )
        if body.oauth_scopes is not None:
            updates.append("oauth_scopes = %s")
            params.append(body.oauth_scopes.strip())
        if body.extra_headers is not None:
            updates.append("extra_headers = %s::jsonb")
            params.append(json.dumps(_validate_extra_headers(body.extra_headers)))
        if body.enabled is not None:
            updates.append("enabled = %s")
            params.append(body.enabled)
        if body.timeout_ms is not None:
            updates.append("timeout_ms = %s")
            params.append(body.timeout_ms)

        params.append(server_id)
        cur.execute(
            f"""
            UPDATE mcp_servers SET {", ".join(updates)}
            WHERE id = %s
            RETURNING id, name, display_name, description, url, auth_type, auth_header_name,
                      encrypted_token IS NOT NULL AS has_token,
                      credential_scope, oauth_client_id,
                      oauth_client_secret IS NOT NULL AS has_oauth_secret, oauth_scopes,
                      extra_headers, enabled, timeout_ms, cached_tools,
                      last_synced_at, last_sync_error, created_at, updated_at
            """,
            params,
        )
        return McpServer(**cur.fetchone())


@router.delete("/servers/{server_id}", status_code=204, summary="MCP 서버 삭제")
def delete_server(server_id: int) -> None:
    with connect() as conn:
        deleted = conn.execute(
            "DELETE FROM mcp_servers WHERE id = %s", (server_id,)
        ).rowcount
    if deleted == 0:
        raise HTTPException(404, "MCP 서버를 찾을 수 없습니다")


@router.post(
    "/servers/{server_id}/sync",
    summary="업스트림 MCP 서버 연결 시험 및 도구 목록 동기화",
)
def sync_server(server_id: int) -> McpServer:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT id, name, url, auth_type, auth_header_name, encrypted_token,
                   credential_scope, extra_headers, timeout_ms
            FROM mcp_servers WHERE id = %s
            """,
            (server_id,),
        )
        srv = cur.fetchone()
    if srv is None:
        raise HTTPException(404, "MCP 서버를 찾을 수 없습니다")

    if srv["credential_scope"] == "per_user_oauth" and srv["encrypted_token"] is None:
        from app.mcp_oauth import discover_mcp_oauth

        try:
            discover_mcp_oauth(srv["url"])
        except (httpx2.HTTPError, RuntimeError, ValueError) as err:
            err_msg = f"OAuth 탐색 실패: {err}"
            with connect() as conn:
                conn.execute(
                    "UPDATE mcp_servers SET last_sync_error = %s, updated_at = now() WHERE id = %s",
                    (err_msg[:500], server_id),
                )
            raise HTTPException(502, err_msg) from None
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                UPDATE mcp_servers
                SET last_synced_at = now(), last_sync_error = NULL, updated_at = now()
                WHERE id = %s
                RETURNING id, name, display_name, description, url, auth_type, auth_header_name,
                          encrypted_token IS NOT NULL AS has_token,
                          credential_scope, oauth_client_id,
                          oauth_client_secret IS NOT NULL AS has_oauth_secret, oauth_scopes,
                          extra_headers, enabled, timeout_ms, cached_tools,
                          last_synced_at, last_sync_error, created_at, updated_at
                """,
                (server_id,),
            )
            return McpServer(**cur.fetchone())

    if srv["credential_scope"] == "per_user_token" and srv["encrypted_token"] is None:
        try:
            with httpx2.Client(timeout=10.0, follow_redirects=False) as client:
                probe = client.post(
                    srv["url"],
                    headers={
                        "Content-Type": "application/json",
                        "Accept": "application/json, text/event-stream",
                    },
                    json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
                )
            if probe.status_code >= 500:
                raise RuntimeError(f"HTTP {probe.status_code}")
        except (httpx2.HTTPError, RuntimeError) as err:
            err_msg = f"연결 확인 실패: {err}"
            with connect() as conn:
                conn.execute(
                    "UPDATE mcp_servers SET last_sync_error = %s, updated_at = now() WHERE id = %s",
                    (err_msg[:500], server_id),
                )
            raise HTTPException(502, err_msg) from None
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                UPDATE mcp_servers
                SET last_synced_at = now(), last_sync_error = NULL, updated_at = now()
                WHERE id = %s
                RETURNING id, name, display_name, description, url, auth_type, auth_header_name,
                          encrypted_token IS NOT NULL AS has_token,
                          credential_scope, oauth_client_id,
                          oauth_client_secret IS NOT NULL AS has_oauth_secret, oauth_scopes,
                          extra_headers, enabled, timeout_ms, cached_tools,
                          last_synced_at, last_sync_error, created_at, updated_at
                """,
                (server_id,),
            )
            return McpServer(**cur.fetchone())

    token: str | None = None
    if srv["auth_type"] != "none" and srv["encrypted_token"] is not None:
        try:
            token = crypto.open_key(
                crypto.box, f"mcp:{srv['name']}", bytes(srv["encrypted_token"])
            )
        except crypto.CannotOpen:
            raise HTTPException(
                503, "마스터 키가 없거나 달라서 MCP 인증 토큰을 풀 수 없습니다"
            ) from None

    try:
        tools = fetch_upstream_mcp_tools(
            url=srv["url"],
            auth_type=srv["auth_type"],
            auth_header_name=srv["auth_header_name"],
            token=token,
            extra_headers=srv["extra_headers"] or {},
            timeout_ms=srv["timeout_ms"],
        )
    except (httpx2.HTTPError, RuntimeError, ValueError) as err:
        err_msg = f"연결 또는 도구 조회 실패: {err}"
        with connect() as conn:
            conn.execute(
                """
                UPDATE mcp_servers
                SET last_sync_error = %s, updated_at = now()
                WHERE id = %s
                """,
                (err_msg[:500], server_id),
            )
        raise HTTPException(502, err_msg) from None

    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            UPDATE mcp_servers
            SET cached_tools = %s::jsonb, last_synced_at = now(), last_sync_error = NULL, updated_at = now()
            WHERE id = %s
            RETURNING id, name, display_name, description, url, auth_type, auth_header_name,
                      encrypted_token IS NOT NULL AS has_token,
                      credential_scope, oauth_client_id,
                      oauth_client_secret IS NOT NULL AS has_oauth_secret, oauth_scopes,
                      extra_headers, enabled, timeout_ms, cached_tools,
                      last_synced_at, last_sync_error, created_at, updated_at
            """,
            (json.dumps(tools), server_id),
        )
        return McpServer(**cur.fetchone())


PERM_SELECT = """
    SELECT p.id, p.server_id, s.name AS server_name, s.display_name AS server_display_name,
           p.team_id, t.name AS team_name, p.api_key_id, k.name AS api_key_name,
           p.allowed_tools, p.denied_tools, p.enabled, p.created_at, p.updated_at
    FROM mcp_permissions p
    JOIN mcp_servers s ON s.id = p.server_id
    LEFT JOIN teams t ON t.id = p.team_id
    LEFT JOIN api_keys k ON k.id = p.api_key_id
"""


@router.get("/permissions", summary="MCP 접근 권한 정책 목록")
def list_permissions(
    server_id: Annotated[int | None, Query(ge=1)] = None,
) -> list[McpPermission]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            PERM_SELECT
            + """
            WHERE (%s::bigint IS NULL OR p.server_id = %s)
            ORDER BY p.server_id, p.team_id NULLS FIRST, p.api_key_id NULLS FIRST
            """,
            (server_id, server_id),
        )
        return [McpPermission(**row) for row in cur]


@router.post("/permissions", status_code=201, summary="MCP 접근 권한 정책 추가")
def create_permission(body: NewMcpPermission) -> McpPermission:
    if body.api_key_id is not None and body.team_id is None:
        raise HTTPException(
            422, "특정 키 정책을 만들 때는 team_id를 함께 지정해야 합니다"
        )
    allowed = _clean_tools(body.allowed_tools)
    denied = _clean_tools(body.denied_tools)
    try:
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                INSERT INTO mcp_permissions (server_id, team_id, api_key_id, allowed_tools, denied_tools, enabled)
                VALUES (%s, %s, %s, %s, %s, %s)
                RETURNING id
                """,
                (
                    body.server_id,
                    body.team_id,
                    body.api_key_id,
                    allowed,
                    denied,
                    body.enabled,
                ),
            )
            perm_id = cur.fetchone()["id"]
            cur.execute(PERM_SELECT + " WHERE p.id = %s", (perm_id,))
            return McpPermission(**cur.fetchone())
    except UniqueViolation:
        raise HTTPException(
            409, "같은 서버·대상(전사/팀/키)의 정책이 이미 있습니다"
        ) from None
    except ForeignKeyViolation:
        raise HTTPException(404, "지정한 서버, 팀 또는 키를 찾을 수 없습니다") from None


@router.put("/permissions/{perm_id}", summary="MCP 접근 권한 정책 수정")
def update_permission(perm_id: int, body: UpdateMcpPermission) -> McpPermission:
    updates = ["updated_at = now()"]
    params: list[Any] = []
    if body.allowed_tools is not None:
        updates.append("allowed_tools = %s")
        params.append(_clean_tools(body.allowed_tools))
    if body.denied_tools is not None:
        updates.append("denied_tools = %s")
        params.append(_clean_tools(body.denied_tools))
    if body.enabled is not None:
        updates.append("enabled = %s")
        params.append(body.enabled)
    params.append(perm_id)

    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            f"UPDATE mcp_permissions SET {', '.join(updates)} WHERE id = %s RETURNING id",
            params,
        )
        if cur.fetchone() is None:
            raise HTTPException(404, "MCP 권한 정책을 찾을 수 없습니다")
        cur.execute(PERM_SELECT + " WHERE p.id = %s", (perm_id,))
        return McpPermission(**cur.fetchone())


@router.delete(
    "/permissions/{perm_id}", status_code=204, summary="MCP 접근 권한 정책 삭제"
)
def delete_permission(perm_id: int) -> None:
    with connect() as conn:
        deleted = conn.execute(
            "DELETE FROM mcp_permissions WHERE id = %s", (perm_id,)
        ).rowcount
    if deleted == 0:
        raise HTTPException(404, "MCP 권한 정책을 찾을 수 없습니다")


# 화면이 받아서 거르는 기록의 최대 건수
MAX_LOGS = 2000


@router.get("/logs", summary="최근 MCP 도구 호출 로그")
def list_mcp_logs(
    teams: AllowedTeams,
    team_id: Annotated[int | None, Query(ge=1)] = None,
    server_name: str | None = None,
    status: str | None = None,
    run_id: str | None = None,
    limit: Annotated[int, Query(ge=1, le=MAX_LOGS)] = 30,
) -> list[McpCallLog]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT l.id, l.run_id, t.name AS team,
                   COALESCE(mine.name, t.name) AS place,
                   COALESCE(s.name, k.name) AS service,
                   l.user_id, a.name AS employee, l.server_id, l.server_name, l.tool_name,
                   l.status, l.error_code, l.personal_info, l.logged_info, l.latency_ms, l.created_at
            FROM mcp_call_logs l
            JOIN teams t ON t.id = l.team_id
            JOIN api_keys k ON k.id = l.api_key_id
            LEFT JOIN services s ON s.id = k.service_id
            LEFT JOIN login_accounts a ON a.employee_no = l.user_id
            LEFT JOIN teams mine ON mine.id = a.team_id
            WHERE (%(team_id)s::bigint IS NULL OR l.team_id = %(team_id)s)
              AND (%(teams)s::bigint[] IS NULL OR l.team_id = ANY(%(teams)s))
              AND (%(server_name)s::text IS NULL OR l.server_name = %(server_name)s)
              AND (%(status)s::text IS NULL OR l.status = %(status)s)
              AND (%(run_id)s::text IS NULL OR l.run_id = %(run_id)s)
            ORDER BY l.created_at DESC
            LIMIT %(limit)s
            """,
            {
                "team_id": team_id,
                "teams": teams,
                "server_name": server_name,
                "status": status,
                "run_id": run_id,
                "limit": limit,
            },
        )
        return [McpCallLog(**row) for row in cur]


RUNS_SUMMARY_SQL = """
    WITH combined AS (
        SELECT run_id, team_id, user_id,
               1 AS llm_call, 0 AS mcp_call,
               CASE WHEN error_code = 'personal_info_blocked' THEN 1 ELSE 0 END AS blocked_call,
               CASE WHEN personal_info IS NOT NULL AND error_code IS DISTINCT FROM 'personal_info_blocked' THEN 1 ELSE 0 END AS masked_call,
               COALESCE(cost_usd, 0) AS cost_usd,
               created_at
        FROM request_logs
        WHERE run_id IS NOT NULL
          AND (%(teams)s::bigint[] IS NULL OR team_id = ANY(%(teams)s))
        UNION ALL
        SELECT run_id, team_id, user_id,
               0 AS llm_call, 1 AS mcp_call,
               CASE WHEN status IN ('blocked_permission', 'blocked_guardrail') THEN 1 ELSE 0 END AS blocked_call,
               CASE WHEN personal_info IS NOT NULL AND status = 'ok' THEN 1 ELSE 0 END AS masked_call,
               0::numeric AS cost_usd,
               created_at
        FROM mcp_call_logs
        WHERE run_id IS NOT NULL
          AND (%(teams)s::bigint[] IS NULL OR team_id = ANY(%(teams)s))
    )
    SELECT c.run_id,
           MAX(t.name) AS team,
           COALESCE(MAX(mine.name), MAX(t.name)) AS place,
           MAX(c.user_id) AS user_id,
           MAX(a.name) AS employee,
           SUM(c.llm_call)::int AS llm_calls,
           SUM(c.mcp_call)::int AS mcp_calls,
           SUM(c.blocked_call)::int AS blocked_calls,
           SUM(c.masked_call)::int AS masked_calls,
           COALESCE(SUM(c.cost_usd), 0) AS total_cost_usd,
           MIN(c.created_at) AS started_at,
           MAX(c.created_at) AS finished_at
    FROM combined c
    JOIN teams t ON t.id = c.team_id
    LEFT JOIN login_accounts a ON a.employee_no = c.user_id
    LEFT JOIN teams mine ON mine.id = a.team_id
"""


@router.get("/runs", summary="최근 에이전트 작업(run_id) 목록")
def list_agent_runs(
    teams: AllowedTeams,
    limit: Annotated[int, Query(ge=1, le=MAX_LOGS)] = 20,
) -> list[AgentRunSummary]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            RUNS_SUMMARY_SQL
            + " GROUP BY c.run_id ORDER BY MAX(c.created_at) DESC LIMIT %(limit)s",
            {"teams": teams, "limit": limit},
        )
        return [AgentRunSummary(**row) for row in cur]


@router.get("/runs/{run_id}", summary="에이전트 작업 하나(LLM + MCP 통합 타임라인)")
def get_agent_run(run_id: str, teams: AllowedTeams) -> AgentRunDetail:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            RUNS_SUMMARY_SQL + " WHERE c.run_id = %(run_id)s GROUP BY c.run_id",
            {"teams": teams, "run_id": run_id},
        )
        summary_row = cur.fetchone()
        if summary_row is None:
            raise HTTPException(404, "에이전트 작업 기록을 찾을 수 없습니다")

        cur.execute(
            """
            SELECT id, created_at, latency_ms, status_code, error_code, personal_info,
                   model_alias, provider_model, input_tokens, output_tokens, cost_usd
            FROM request_logs
            WHERE run_id = %(run_id)s
              AND (%(teams)s::bigint[] IS NULL OR team_id = ANY(%(teams)s))
            ORDER BY created_at ASC
            """,
            {"run_id": run_id, "teams": teams},
        )
        llm_events = [
            AgentRunEvent(
                kind="llm",
                id=row["id"],
                created_at=row["created_at"],
                latency_ms=row["latency_ms"],
                status=str(row["status_code"]),
                error_code=row["error_code"],
                personal_info=row["personal_info"],
                model_alias=row["model_alias"],
                provider_model=row["provider_model"],
                input_tokens=row["input_tokens"],
                output_tokens=row["output_tokens"],
                cost_usd=row["cost_usd"],
            )
            for row in cur
        ]

        cur.execute(
            """
            SELECT id, created_at, latency_ms, status, error_code, personal_info,
                   server_name, tool_name
            FROM mcp_call_logs
            WHERE run_id = %(run_id)s
              AND (%(teams)s::bigint[] IS NULL OR team_id = ANY(%(teams)s))
            ORDER BY created_at ASC
            """,
            {"run_id": run_id, "teams": teams},
        )
        mcp_events = [
            AgentRunEvent(
                kind="mcp",
                id=row["id"],
                created_at=row["created_at"],
                latency_ms=row["latency_ms"],
                status=row["status"],
                error_code=row["error_code"],
                personal_info=row["personal_info"],
                server_name=row["server_name"],
                tool_name=row["tool_name"],
            )
            for row in cur
        ]

    events = sorted(llm_events + mcp_events, key=lambda e: e.created_at)
    return AgentRunDetail(summary=AgentRunSummary(**summary_row), events=events)
