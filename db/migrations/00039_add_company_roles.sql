-- +goose Up
-- 회사 전체를 맡는 보안 관리자와 감사자. 맡을 조직을 고르지 않으므로 team_id가 비어 있다.
-- 할 수 있는 일은 console-api/app/auth.py에 있다.
ALTER TABLE console_roles
    DROP CONSTRAINT console_roles_pkey,
    ALTER COLUMN team_id DROP NOT NULL,
    ADD CONSTRAINT console_roles_account_team_key UNIQUE NULLS NOT DISTINCT (account_id, team_id),
    DROP CONSTRAINT console_roles_role_check,
    ADD CONSTRAINT console_roles_role_check CHECK (
        (team_id IS NOT NULL AND role IN ('org_manager', 'budget_manager', 'developer'))
        OR (team_id IS NULL AND role IN ('security_admin', 'auditor')));

COMMENT ON COLUMN console_roles.team_id IS '이 조직과 그 아래 모든 조직에 적용한다. 비어 있으면 회사 전체다';

-- +goose Down
DELETE FROM console_roles WHERE team_id IS NULL;
ALTER TABLE console_roles
    DROP CONSTRAINT console_roles_account_team_key,
    ADD PRIMARY KEY (account_id, team_id),
    DROP CONSTRAINT console_roles_role_check,
    ADD CONSTRAINT console_roles_role_check CHECK (role IN ('org_manager', 'budget_manager', 'developer'));
COMMENT ON COLUMN console_roles.team_id IS '이 조직과 그 아래 모든 조직에 적용한다';
