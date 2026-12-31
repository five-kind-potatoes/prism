-- +goose Up
-- 콘솔 권한은 00032부터 console_roles에 있다. 그때 교체 중이던 이전 서버 때문에 남겨 둔 표를 지운다.
-- 팀을 옮길 때 실행되는 함수가 console_permissions도 지우고 있어, 표보다 함수를 먼저 바꾼다.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION drop_console_permissions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM console_roles WHERE account_id = NEW.id;
    RETURN NULL;
END
$$;
-- +goose StatementEnd
DROP TABLE console_permissions;
DROP TABLE position_permissions;

-- +goose Down
-- 표만 다시 만든다. 안에 있던 권한은 돌아오지 않지만, 쓰는 서버가 없다.
CREATE TABLE position_permissions (
    position_id BIGINT  NOT NULL REFERENCES positions (id) ON DELETE CASCADE,
    permission  TEXT    NOT NULL,
    is_company  BOOLEAN NOT NULL,
    PRIMARY KEY (position_id, permission)
);
COMMENT ON COLUMN position_permissions.is_company IS 'true면 회사 전체, false면 그 직원의 팀에만 적용한다';
CREATE TABLE console_permissions (
    account_id BIGINT NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    permission TEXT   NOT NULL,
    team_id    BIGINT REFERENCES teams (id) ON DELETE CASCADE,
    UNIQUE NULLS NOT DISTINCT (account_id, permission, team_id)
);
COMMENT ON COLUMN console_permissions.team_id IS '비어 있으면 회사 전체';
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION drop_console_permissions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM console_permissions WHERE account_id = NEW.id;
    DELETE FROM console_roles WHERE account_id = NEW.id;
    RETURN NULL;
END
$$;
-- +goose StatementEnd
