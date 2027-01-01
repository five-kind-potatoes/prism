-- +goose Up
-- MCP 서버별 인증 범위(공용 shared / 직원 개인 OAuth 2.1 / 직원 개인 토큰)와 직원별 암호화 자격 증명 저장소.
ALTER TABLE mcp_servers
    ADD COLUMN credential_scope    TEXT  NOT NULL DEFAULT 'shared'
        CHECK (credential_scope IN ('shared', 'per_user_oauth', 'per_user_token')),
    ADD COLUMN oauth_client_id     TEXT,
    ADD COLUMN oauth_client_secret BYTEA,
    ADD COLUMN oauth_scopes        TEXT  NOT NULL DEFAULT '';

COMMENT ON COLUMN mcp_servers.credential_scope IS 'shared: 관리자 공용 토큰, per_user_oauth: 직원별 OAuth 2.1(Discovery+DCR+PKCE), per_user_token: 직원 개인 토큰';

CREATE TABLE mcp_user_credentials (
    id                      BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id              BIGINT      NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    server_id               BIGINT      NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
    encrypted_access_token  BYTEA       NOT NULL,
    encrypted_refresh_token BYTEA,
    token_endpoint          TEXT,
    oauth_client_id         TEXT,
    expires_at              TIMESTAMPTZ,
    connected_as            TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (account_id, server_id)
);

CREATE INDEX ON mcp_user_credentials (server_id);
CREATE INDEX ON mcp_user_credentials (account_id);

COMMENT ON TABLE mcp_user_credentials IS '직원(login_accounts)별 개인 MCP OAuth/PAT 자격 증명. 원문은 AES-256-GCM으로 암호화해 보관한다';

CREATE TABLE mcp_oauth_states (
    state                   TEXT        PRIMARY KEY,
    account_id              BIGINT      NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    server_id               BIGINT      NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
    code_verifier           TEXT        NOT NULL,
    redirect_uri            TEXT        NOT NULL,
    token_endpoint          TEXT        NOT NULL,
    client_id               TEXT        NOT NULL,
    encrypted_client_secret BYTEA,
    resource_url            TEXT,
    expires_at              TIMESTAMPTZ NOT NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON mcp_oauth_states (expires_at);

-- +goose Down
DROP TABLE mcp_oauth_states;
DROP TABLE mcp_user_credentials;
ALTER TABLE mcp_servers
    DROP COLUMN oauth_scopes,
    DROP COLUMN oauth_client_secret,
    DROP COLUMN oauth_client_id,
    DROP COLUMN credential_scope;
