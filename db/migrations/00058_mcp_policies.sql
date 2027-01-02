-- +goose Up
-- MCP 정책. LLM 정책과 같은 표에 두고 kind로 나눈다. 적용 대상, 켜고 끄기, 따르는 순서는 같다.
-- 회사 기준의 도구와 검사는 그대로 적용하고, 정책은 도구를 좁히거나 검사를 더한다.
ALTER TABLE policies
    ADD COLUMN kind        TEXT NOT NULL DEFAULT 'llm' CHECK (kind IN ('llm', 'mcp')),
    ADD COLUMN tool_mode   TEXT NOT NULL DEFAULT 'follow' CHECK (tool_mode IN ('follow', 'all', 'chosen')),
    ADD COLUMN result_mode TEXT NOT NULL DEFAULT 'follow' CHECK (result_mode IN ('follow', 'all', 'chosen')),
    DROP CONSTRAINT policies_name_key,
    DROP CONSTRAINT policies_base_is_complete,
    ADD CONSTRAINT policies_name_key UNIQUE (kind, name),
    ADD CONSTRAINT policies_settings_fit_kind CHECK (
        CASE kind WHEN 'mcp' THEN alias_mode = 'follow' ELSE tool_mode = 'follow' AND result_mode = 'follow' END),
    ADD CONSTRAINT policies_base_is_complete CHECK (
        NOT is_base OR (team_id IS NULL AND is_on AND NOT is_first AND guard_mode <> 'follow' AND
                        CASE kind WHEN 'mcp' THEN tool_mode <> 'follow' AND result_mode <> 'follow'
                                  ELSE alias_mode <> 'follow' END));

COMMENT ON COLUMN policies.guard_mode IS 'LLM은 질문, MCP는 도구에 보낼 값의 검사. follow=다음 정책을 따름, all=모든 가드레일, chosen=policy_guardrails에 고른 것만';
COMMENT ON COLUMN policies.result_mode IS 'MCP 도구가 돌려준 결과의 검사. 값의 뜻은 guard_mode와 같다';
COMMENT ON COLUMN policies.tool_mode IS 'MCP 도구. follow=다음 정책을 따름, all=회사에서 허용한 모두, chosen=policy_tools에 고른 것만';

DROP INDEX policies_one_on_idx;
DROP INDEX policies_one_base_idx;
CREATE UNIQUE INDEX policies_one_on_idx ON policies (kind, COALESCE(team_id, 0)) WHERE is_on AND NOT is_base;
CREATE UNIQUE INDEX policies_one_base_idx ON policies (kind) WHERE is_base;

ALTER TABLE policy_guardrails
    ADD COLUMN is_result BOOLEAN NOT NULL DEFAULT false,
    DROP CONSTRAINT policy_guardrails_pkey,
    ADD PRIMARY KEY (policy_id, guardrail_id, is_result);
COMMENT ON COLUMN policy_guardrails.is_result IS 'MCP 도구의 결과를 검사하는 가드레일';

-- 정책에서 고른 도구. 줄이 없는 서버는 쓸 수 없다
CREATE TABLE policy_tools (
    policy_id BIGINT NOT NULL REFERENCES policies (id) ON DELETE CASCADE,
    server_id BIGINT NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
    tools     TEXT[] NOT NULL CHECK (cardinality(tools) > 0),
    PRIMARY KEY (policy_id, server_id)
);
CREATE INDEX policy_tools_server_idx ON policy_tools (server_id);

-- 지금까지처럼 회사에서 허용한 도구를 모두 쓰고, 회사 기준만 검사하는 것으로 시작한다
INSERT INTO policies (name, kind, is_base, is_on, guard_mode, result_mode, tool_mode)
VALUES ('기본 정책', 'mcp', true, true, 'all', 'all', 'all');

-- 종류를 적지 않으면 LLM 정책이다
DROP FUNCTION policy_line(BIGINT);
-- +goose StatementBegin
CREATE FUNCTION policy_line(BIGINT, TEXT DEFAULT 'llm') RETURNS TABLE (id BIGINT, place BIGINT) LANGUAGE sql STABLE AS $$
    SELECT p.id, row_number() OVER (ORDER BY
        CASE WHEN p.is_base THEN 3 WHEN p.is_first THEN 0 WHEN p.team_id IS NOT NULL THEN 1 ELSE 2 END, o.depth, p.id)
    FROM policies p LEFT JOIN org_line($1) o ON o.id = p.team_id
    WHERE p.kind = $2 AND p.is_on AND (p.team_id IS NULL OR o.id IS NOT NULL)
$$;
-- +goose StatementEnd

-- +goose Down
DROP FUNCTION policy_line(BIGINT, TEXT);
DELETE FROM policies WHERE kind = 'mcp';
DROP TABLE policy_tools;
ALTER TABLE policy_guardrails DROP CONSTRAINT policy_guardrails_pkey;
ALTER TABLE policy_guardrails DROP COLUMN is_result, ADD PRIMARY KEY (policy_id, guardrail_id);
DROP INDEX policies_one_on_idx;
DROP INDEX policies_one_base_idx;
ALTER TABLE policies
    DROP CONSTRAINT policies_name_key,
    DROP CONSTRAINT policies_base_is_complete,
    DROP CONSTRAINT policies_settings_fit_kind,
    DROP COLUMN kind, DROP COLUMN tool_mode, DROP COLUMN result_mode,
    ADD CONSTRAINT policies_name_key UNIQUE (name),
    ADD CONSTRAINT policies_base_is_complete CHECK (
        NOT is_base OR (team_id IS NULL AND is_on AND NOT is_first AND guard_mode <> 'follow' AND alias_mode <> 'follow'));
COMMENT ON COLUMN policies.guard_mode IS 'follow=다음 정책을 따름, all=모든 가드레일, chosen=policy_guardrails에 고른 것만';
CREATE UNIQUE INDEX policies_one_on_idx ON policies (COALESCE(team_id, 0)) WHERE is_on AND NOT is_base;
CREATE UNIQUE INDEX policies_one_base_idx ON policies (is_base) WHERE is_base;
-- +goose StatementBegin
CREATE FUNCTION policy_line(BIGINT) RETURNS TABLE (id BIGINT, place BIGINT) LANGUAGE sql STABLE AS $$
    SELECT p.id, row_number() OVER (ORDER BY
        CASE WHEN p.is_base THEN 3 WHEN p.is_first THEN 0 WHEN p.team_id IS NOT NULL THEN 1 ELSE 2 END, o.depth, p.id)
    FROM policies p LEFT JOIN org_line($1) o ON o.id = p.team_id
    WHERE p.is_on AND (p.team_id IS NULL OR o.id IS NOT NULL)
$$;
-- +goose StatementEnd
