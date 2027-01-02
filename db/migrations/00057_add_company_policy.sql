-- +goose Up
-- 전사 정책. 회사 기준은 모든 팀에 적용하고, 팀 정책은 그 안에서 더하거나 고른다.
-- 처음에는 모든 항목을 항상 검사하고, 모델과 도구를 제한하지 않는다.
-- 정책에서 가드레일을 골라 일부만 검사하던 팀도 이제 모두 검사한다.
CREATE TABLE company_policy (
    id                 BOOLEAN     PRIMARY KEY DEFAULT true CHECK (id),
    approves_budget    BOOLEAN     NOT NULL DEFAULT true,
    approves_exception BOOLEAN     NOT NULL DEFAULT true,
    can_edit_budget    BOOLEAN     NOT NULL DEFAULT false,
    can_edit_org       BOOLEAN     NOT NULL DEFAULT false,
    version            INTEGER     NOT NULL DEFAULT 1,
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO company_policy DEFAULT VALUES;

COMMENT ON TABLE company_policy IS '회사에 하나뿐인 설정. 줄은 언제나 하나다';
COMMENT ON COLUMN company_policy.approves_budget IS '예산 신청이 결재경로를 거치는지. 아니면 바로 예산 담당자가 승인한다';
COMMENT ON COLUMN company_policy.approves_exception IS '보안 예외 신청이 결재경로를 거치는지. 아니면 바로 보안 관리자가 승인한다';
COMMENT ON COLUMN company_policy.can_edit_budget IS '재무 시스템에서 받은 예산을 관리자가 고칠 수 있는지. 고친 값은 파일을 다시 올려도 남는다';
COMMENT ON COLUMN company_policy.can_edit_org IS '인사 시스템에서 받은 조직의 위 조직을 관리자가 고칠 수 있는지';

-- 가드레일에 담긴 검사 항목은 모든 팀이 항상 검사한다. 그러지 않을 항목만 여기에 둔다
CREATE TABLE company_policy_items (
    item_id BIGINT PRIMARY KEY REFERENCES guardrail_items (id) ON DELETE CASCADE,
    mode    TEXT   NOT NULL CHECK (mode IN ('team', 'out'))
);
COMMENT ON COLUMN company_policy_items.mode IS 'team=정책에서 고른 팀만 검사, out=회사 기준에서 빼서 아무도 검사하지 않음';

-- 회사에서 막은 모델. 여기에 없으면 쓸 수 있다
CREATE TABLE company_policy_aliases (
    alias TEXT PRIMARY KEY REFERENCES model_aliases (alias) ON DELETE CASCADE ON UPDATE CASCADE
);

-- MCP 서버에서 허용한 권한(도구). 여기에 없는 서버는 회사에서 제한하지 않는다
CREATE TABLE company_policy_servers (
    server_id BIGINT PRIMARY KEY REFERENCES mcp_servers (id) ON DELETE CASCADE,
    tools     TEXT[] NOT NULL
);
COMMENT ON COLUMN company_policy_servers.tools IS '허용한 도구. 비어 있으면 회사 기준에서 뺀 서버라 모두 막는다';

-- 파일로 받은 값을 따로 둔다. 지금 값과 다르면 관리자가 고친 것이다
ALTER TABLE teams
    ADD COLUMN synced_monthly_usd NUMERIC(14, 6),
    ADD COLUMN synced_org_usd     NUMERIC(14, 6),
    ADD COLUMN synced_parent_id   BIGINT REFERENCES teams (id) ON DELETE SET NULL;
COMMENT ON COLUMN teams.synced_monthly_usd IS '재무 시스템에서 받은 monthly_budget_usd. budget_synced_at이 있을 때만 뜻이 있다';
COMMENT ON COLUMN teams.synced_org_usd IS '재무 시스템에서 받은 org_budget_usd';
COMMENT ON COLUMN teams.synced_parent_id IS '인사 시스템에서 받은 위 조직. hr_synced_at이 있을 때만 뜻이 있다';
UPDATE teams SET synced_monthly_usd = monthly_budget_usd, synced_org_usd = org_budget_usd WHERE budget_synced_at IS NOT NULL;
UPDATE teams SET synced_parent_id = parent_id WHERE hr_synced_at IS NOT NULL;

-- 받은 값을 마지막으로 고친 사람과 사유. 줄이 있는 조직은 파일을 다시 올려도 고친 값을 지킨다
CREATE TABLE synced_edits (
    team_id     BIGINT      NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    kind        TEXT        NOT NULL CHECK (kind IN ('budget', 'org')),
    employee_no TEXT,
    name        TEXT        NOT NULL,
    reason      TEXT        NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (team_id, kind)
);

-- +goose Down
DROP TABLE synced_edits;
ALTER TABLE teams DROP COLUMN synced_parent_id, DROP COLUMN synced_org_usd, DROP COLUMN synced_monthly_usd;
DROP TABLE company_policy_servers;
DROP TABLE company_policy_aliases;
DROP TABLE company_policy_items;
DROP TABLE company_policy;
