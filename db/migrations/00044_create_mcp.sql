-- +goose Up
-- MCP 게이트웨이 서버 목록, 접근 권한 정책, 호출 감사 로그, 그리고 에이전트 작업 묶음(run_id).
CREATE TABLE mcp_servers (
    id               BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name             TEXT        NOT NULL UNIQUE CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,47}$'),
    display_name     TEXT        NOT NULL CHECK (btrim(display_name) <> ''),
    description      TEXT        NOT NULL DEFAULT '',
    url              TEXT        NOT NULL CHECK (url ~ '^https?://'),
    auth_type        TEXT        NOT NULL DEFAULT 'none' CHECK (auth_type IN ('none', 'bearer', 'header')),
    auth_header_name TEXT        NOT NULL DEFAULT 'Authorization',
    encrypted_token  BYTEA,
    extra_headers    JSONB       NOT NULL DEFAULT '{}'::jsonb,
    enabled          BOOLEAN     NOT NULL DEFAULT true,
    timeout_ms       INTEGER     NOT NULL DEFAULT 30000 CHECK (timeout_ms BETWEEN 1000 AND 120000),
    cached_tools     JSONB       NOT NULL DEFAULT '[]'::jsonb,
    last_synced_at   TIMESTAMPTZ,
    last_sync_error  TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE mcp_servers IS 'Prism MCP 게이트웨이가 연결하는 사내·외부 Streamable HTTP MCP 서버';
COMMENT ON COLUMN mcp_servers.name IS '도구 이름 충돌을 막기 위해 앞에 붙이는 짧은 이름. 예: github, notion, ops';
COMMENT ON COLUMN mcp_servers.encrypted_token IS 'console-api의 crypto.py가 AAD("mcp:" || name)로 암호화한 업스트림 인증 토큰';
COMMENT ON COLUMN mcp_servers.extra_headers IS '비밀이 아닌 추가 HTTP 헤더. 예: {"X-MCP-Toolsets": "repos,issues", "Notion-Version": "2022-06-28"}';

CREATE TABLE mcp_permissions (
    id            BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    server_id     BIGINT      NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
    team_id       BIGINT      REFERENCES teams (id) ON DELETE CASCADE,
    api_key_id    BIGINT      REFERENCES api_keys (id) ON DELETE CASCADE,
    allowed_tools TEXT[]      NOT NULL DEFAULT '{}',
    denied_tools  TEXT[]      NOT NULL DEFAULT '{}',
    enabled       BOOLEAN     NOT NULL DEFAULT true,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (api_key_id IS NULL OR team_id IS NOT NULL)
);

-- 같은 서버에 대해 전사(team_id IS NULL), 특정 팀, 특정 키마다 정책은 하나만 둔다.
CREATE UNIQUE INDEX mcp_permissions_scope_uidx
    ON mcp_permissions (server_id, COALESCE(team_id, 0), COALESCE(api_key_id, 0));
CREATE INDEX ON mcp_permissions (team_id);
CREATE INDEX ON mcp_permissions (api_key_id);

COMMENT ON TABLE mcp_permissions IS 'MCP 서버·도구 접근 권한. api_key_id > team_id > 전사(NULL) 순으로 적용하고, denied_tools가 항상 우선한다';
COMMENT ON COLUMN mcp_permissions.allowed_tools IS '허용할 도구 이름 목록. 비어 있으면 denied_tools에 없는 모든 도구를 허용한다';
COMMENT ON COLUMN mcp_permissions.denied_tools IS '차단할 도구 이름 목록. allowed_tools보다 우선한다';

CREATE TABLE mcp_call_logs (
    id            UUID        PRIMARY KEY,
    run_id        TEXT,
    team_id       BIGINT      NOT NULL REFERENCES teams (id),
    api_key_id    BIGINT      NOT NULL REFERENCES api_keys (id),
    account_id    BIGINT      REFERENCES login_accounts (id),
    user_id       TEXT,
    server_id     BIGINT      REFERENCES mcp_servers (id) ON DELETE SET NULL,
    server_name   TEXT        NOT NULL,
    tool_name     TEXT        NOT NULL,
    status        TEXT        NOT NULL CHECK (status IN (
        'ok', 'blocked_permission', 'blocked_guardrail', 'upstream_error', 'timeout', 'invalid_request'
    )),
    error_code    TEXT,
    personal_info JSONB,
    logged_info   JSONB,
    latency_ms    INTEGER     NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON mcp_call_logs (created_at DESC);
CREATE INDEX ON mcp_call_logs (team_id, created_at DESC);
CREATE INDEX ON mcp_call_logs (run_id, created_at ASC) WHERE run_id IS NOT NULL;
CREATE INDEX ON mcp_call_logs (server_name, created_at DESC);

COMMENT ON TABLE mcp_call_logs IS 'MCP 도구 호출 감사 로그. 인자나 결과 원문은 저장하지 않고 메타데이터와 탐지된 개인정보 건수만 남긴다';

ALTER TABLE request_logs ADD COLUMN run_id TEXT;
CREATE INDEX ON request_logs (run_id, created_at ASC) WHERE run_id IS NOT NULL;
COMMENT ON COLUMN request_logs.run_id IS '에이전트 작업 하나에서 발생한 여러 LLM·MCP 호출을 하나로 묶는 식별자';

ALTER TABLE budget_holds ADD COLUMN run_id TEXT;

-- +goose Down
ALTER TABLE budget_holds DROP COLUMN run_id;
ALTER TABLE request_logs DROP COLUMN run_id;
DROP TABLE mcp_call_logs;
DROP TABLE mcp_permissions;
DROP TABLE mcp_servers;
