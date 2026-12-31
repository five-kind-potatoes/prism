-- +goose Up
-- 팀장과 본부장이 맡는 조직 관리자. 할 수 있는 일은 console-api/app/auth.py에 있다.
ALTER TABLE console_roles
    DROP CONSTRAINT console_roles_role_check,
    ADD CONSTRAINT console_roles_role_check CHECK (role IN ('org_manager', 'budget_manager', 'developer'));

-- +goose Down
DELETE FROM console_roles WHERE role = 'org_manager';
ALTER TABLE console_roles
    DROP CONSTRAINT console_roles_role_check,
    ADD CONSTRAINT console_roles_role_check CHECK (role IN ('budget_manager', 'developer'));
