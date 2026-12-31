-- +goose Up
-- 개발자가 Prism 키를 받지 않고, 연결 프로그램(prism-setup)의 로그인으로 Claude Code와 Codex를 쓴다.
ALTER TABLE teams ADD COLUMN allows_tool_login BOOLEAN NOT NULL DEFAULT false;
COMMENT ON COLUMN teams.allows_tool_login IS 'true면 이 팀의 직원이 개발 도구를 로그인으로 쓴다';

-- 브라우저에서 승인하면 주는 1회용 코드. 연결 프로그램이 바로 로그인으로 바꾼다
CREATE TABLE tool_login_codes (
    code_hash   BYTEA       PRIMARY KEY,
    account_id  BIGINT      NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    challenge   TEXT        NOT NULL,
    device_name TEXT        NOT NULL,
    expires_at  TIMESTAMPTZ NOT NULL
);
COMMENT ON COLUMN tool_login_codes.challenge IS '승인을 요청한 프로그램만 아는 값의 해시(PKCE S256). 코드를 가로채도 쓰지 못하게 한다';

-- 로그인한 PC마다 한 줄. 지우면 그 PC의 토큰도 함께 지워져 바로 못 쓴다
CREATE TABLE tool_logins (
    id           BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id   BIGINT      NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    token_hash   BYTEA       NOT NULL UNIQUE,
    device_name  TEXT        NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX tool_logins_account_idx ON tool_logins (account_id);
COMMENT ON COLUMN tool_logins.last_used_at IS '마지막으로 토큰을 받은 시각';

-- 직원과 도구마다 한 줄. 아무도 원문을 모르는 키라서 직접 쓸 수 없고, 한도와 사용 기록을 잇는 데만 쓴다
ALTER TABLE api_keys ADD COLUMN tool TEXT CHECK (tool IN ('claude_code', 'codex'));
COMMENT ON COLUMN api_keys.tool IS '로그인으로 쓰는 개발 도구. 비어 있으면 사람이 발급한 Prism 키다';
CREATE UNIQUE INDEX api_keys_tool_idx ON api_keys (account_id, team_id, tool) WHERE tool IS NOT NULL;
DROP INDEX api_keys_current_name_idx;
CREATE UNIQUE INDEX api_keys_current_name_idx ON api_keys (team_id, name)
    WHERE revoked_at IS NULL AND replaced_at IS NULL AND tool IS NULL;

-- 요청에 붙이는 짧은 토큰
CREATE TABLE tool_tokens (
    token_hash BYTEA       PRIMARY KEY,
    login_id   BIGINT      NOT NULL REFERENCES tool_logins (id) ON DELETE CASCADE,
    api_key_id BIGINT      NOT NULL REFERENCES api_keys (id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX tool_tokens_login_idx ON tool_tokens (login_id);

-- +goose Down
DROP TABLE tool_tokens, tool_logins, tool_login_codes;
-- 사용 기록이 이어져 있어 지우지 않는다. 이전 버전에서는 폐기한 키로 보인다
UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now()) WHERE tool IS NOT NULL;
DROP INDEX api_keys_current_name_idx;
CREATE UNIQUE INDEX api_keys_current_name_idx ON api_keys (team_id, name)
    WHERE revoked_at IS NULL AND replaced_at IS NULL;
ALTER TABLE api_keys DROP COLUMN tool;
ALTER TABLE teams DROP COLUMN allows_tool_login;
