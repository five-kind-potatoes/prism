-- +goose Up
-- 직위는 이제 정보일 뿐이고 콘솔 권한과 상관없다. rank는 화면에 늘어놓는 순서다.
ALTER TABLE positions ADD COLUMN rank INT NOT NULL DEFAULT 100;
INSERT INTO positions (name) VALUES ('CEO'), ('본부장'), ('실장') ON CONFLICT DO NOTHING;
UPDATE positions SET rank = given.rank
FROM (VALUES ('CEO', 1), ('본부장', 2), ('실장', 3), ('팀장', 4), ('팀원', 5)) AS given (name, rank)
WHERE positions.name = given.name;

-- 직원의 콘솔 역할과 맡은 조직. 조직을 여러 개 맡으면 조직마다 한 줄이다.
-- 전체 관리자는 여기가 아니라 login_accounts.role에 있고, 아무 줄도 없는 직원은 콘솔에 들어올 수 없다.
-- 역할마다 할 수 있는 일은 console-api/app/auth.py에 있다.
CREATE TABLE console_roles (
    account_id BIGINT NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    team_id    BIGINT NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    role       TEXT   NOT NULL CHECK (role IN ('budget_manager', 'developer')),
    PRIMARY KEY (account_id, team_id)
);
CREATE INDEX ON console_roles (team_id);

COMMENT ON TABLE console_roles IS '한 사람의 역할은 하나다. 콘솔 API가 지킨다';
COMMENT ON COLUMN console_roles.team_id IS '이 조직과 그 아래 모든 조직에 적용한다';

-- 지금까지 준 권한을 역할로 옮긴다. 전에 못 하던 일을 하게 되지 않도록, 바꾸는 권한까지 있던 사람만 옮긴다.
-- 보기 권한만 있던 사람은 옮기지 않으므로 전체 관리자가 역할을 다시 정한다.
WITH given AS (
    SELECT account_id, permission, team_id FROM console_permissions
    UNION
    SELECT a.id, p.permission, CASE WHEN p.is_company THEN NULL ELSE a.team_id END
    FROM login_accounts a JOIN position_permissions p ON p.position_id = a.position_id
    WHERE p.is_company OR a.team_id IS NOT NULL
), placed AS (
    -- 회사 전체는 맨 위 조직으로 바꾼다
    SELECT given.account_id, given.permission, teams.id AS team_id
    FROM given
    JOIN login_accounts a ON a.id = given.account_id AND a.role = 'employee'
    JOIN teams ON teams.id = given.team_id OR (given.team_id IS NULL AND teams.parent_id IS NULL)
), roles AS (
    SELECT account_id, team_id, 'budget_manager' AS role FROM placed WHERE permission = 'budget.edit'
    UNION
    SELECT account_id, team_id, 'developer' FROM placed
    WHERE permission IN ('key.edit', 'record.view')
      AND account_id NOT IN (SELECT account_id FROM placed WHERE permission = 'budget.edit')
    GROUP BY account_id, team_id HAVING count(DISTINCT permission) = 2
)
INSERT INTO console_roles (account_id, team_id, role) SELECT account_id, team_id, role FROM roles;

-- 소속 팀을 옮기면 역할도 거둔다. console_permissions는 교체 중인 이전 서버가 쓰므로 함께 지운다.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION drop_console_permissions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM console_permissions WHERE account_id = NEW.id;
    DELETE FROM console_roles WHERE account_id = NEW.id;
    RETURN NULL;
END
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION drop_console_permissions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM console_permissions WHERE account_id = NEW.id;
    RETURN NULL;
END
$$;
-- +goose StatementEnd
DROP TABLE console_roles;
DELETE FROM positions
WHERE name IN ('CEO', '본부장', '실장') AND id NOT IN (SELECT position_id FROM login_accounts WHERE position_id IS NOT NULL);
ALTER TABLE positions DROP COLUMN rank;
