-- +goose Up
-- 직위. 이름과 권한은 전체 관리자가 콘솔에서 정한다.
CREATE TABLE positions (
    id   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name TEXT   NOT NULL UNIQUE
);
INSERT INTO positions (name) VALUES ('팀장'), ('팀원');

-- 직위에 붙은 콘솔 권한. 직원의 팀이나 직위가 바뀌면 권한도 따라 바뀐다.
-- 권한의 종류는 console-api/app/auth.py에 있다.
CREATE TABLE position_permissions (
    position_id BIGINT  NOT NULL REFERENCES positions (id) ON DELETE CASCADE,
    permission  TEXT    NOT NULL,
    is_company  BOOLEAN NOT NULL,
    PRIMARY KEY (position_id, permission)
);

COMMENT ON COLUMN position_permissions.is_company IS 'true면 회사 전체, false면 그 직원의 팀에만 적용한다';

-- 챗봇과 콘솔에 로그인하는 계정. 직원 명단이 따로 생기면 사번으로 연결한다.
CREATE TABLE login_accounts (
    id            BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    employee_no   TEXT        NOT NULL UNIQUE CHECK (employee_no ~ '^[a-z0-9][a-z0-9._-]{0,49}$'),
    name          TEXT        NOT NULL,
    role          TEXT        NOT NULL DEFAULT 'employee' CHECK (role IN ('admin', 'employee')),
    team_id       BIGINT      REFERENCES teams (id),     -- 직원이 남아 있는 팀은 지울 수 없다
    position_id   BIGINT      REFERENCES positions (id),
    is_active     BOOLEAN     NOT NULL DEFAULT true,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON COLUMN login_accounts.employee_no IS '사번(소문자). request_logs.user_id에 같은 값이 남는다';
COMMENT ON COLUMN login_accounts.role IS 'admin은 전체 관리자. employee는 챗봇과, 권한을 받은 콘솔 기능만 쓴다';

-- 아이디와 비밀번호로 로그인하는 수단. 직원 정보와 따로 둔다.
-- 회사 로그인(OIDC 등)을 붙일 때는 이런 표를 하나 더 만들어 같은 계정에 연결하면 된다.
CREATE TABLE login_passwords (
    login_id      TEXT   PRIMARY KEY CHECK (login_id ~ '^[a-z0-9][a-z0-9._@+-]{0,99}$'),
    account_id    BIGINT NOT NULL UNIQUE REFERENCES login_accounts (id) ON DELETE CASCADE,
    password_hash TEXT   NOT NULL
);

COMMENT ON COLUMN login_passwords.login_id IS '로그인할 때 적는 아이디(소문자). 따로 정하지 않으면 사번이고, 이메일도 된다';
COMMENT ON COLUMN login_passwords.password_hash IS 'scrypt 해시. 비밀번호 원문은 저장하지 않는다';

-- 로그인할 때마다 한 줄. 로그아웃하거나 계정을 끄면 지워서 바로 못 쓰게 한다.
CREATE TABLE login_sessions (
    token_hash BYTEA       PRIMARY KEY,
    account_id BIGINT      NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    app        TEXT        NOT NULL CHECK (app IN ('console', 'chat')),
    expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX ON login_sessions (account_id);

COMMENT ON COLUMN login_sessions.token_hash IS '쿠키에 담긴 값의 SHA-256 해시. 원문은 브라우저에만 있다';

-- 직위 권한에 더해 전체 관리자가 직원 한 명에게 따로 준 권한. 여러 팀에 주면 팀마다 한 줄이다.
CREATE TABLE console_permissions (
    account_id BIGINT NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    permission TEXT   NOT NULL,
    team_id    BIGINT REFERENCES teams (id) ON DELETE CASCADE,
    UNIQUE NULLS NOT DISTINCT (account_id, permission, team_id)
);

COMMENT ON COLUMN console_permissions.team_id IS '비어 있으면 회사 전체';

-- 팀을 옮기면 따로 준 권한을 거둔다. 어느 서버나 스크립트가 팀을 바꿔도 빠지지 않게 DB에서 한다.
-- +goose StatementBegin
CREATE FUNCTION drop_console_permissions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM console_permissions WHERE account_id = NEW.id;
    RETURN NULL;
END
$$;
-- +goose StatementEnd
CREATE TRIGGER team_changed AFTER UPDATE OF team_id ON login_accounts
    FOR EACH ROW WHEN (OLD.team_id IS DISTINCT FROM NEW.team_id)
    EXECUTE FUNCTION drop_console_permissions();

-- 비밀번호를 틀린 횟수. 없는 아이디도 똑같이 세어, 어떤 아이디가 있는지 알 수 없게 한다.
CREATE TABLE login_failures (
    login_id   TEXT        PRIMARY KEY,
    count      INT         NOT NULL,
    started_at TIMESTAMPTZ NOT NULL
);

-- 관리자가 설정을 바꾸려 한 기록. 콘솔 API에는 고치거나 지우는 기능이 없다.
CREATE TABLE admin_actions (
    id          BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    employee_no TEXT,
    name        TEXT        NOT NULL,
    action      TEXT        NOT NULL,
    method      TEXT        NOT NULL,
    path        TEXT        NOT NULL,
    details     TEXT,
    status_code INT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON COLUMN admin_actions.employee_no IS '비어 있으면 사람이 아니라 관리자 토큰을 쓴 프로그램이다';
COMMENT ON COLUMN admin_actions.details IS '보낸 내용(JSON). 키와 비밀번호는 가린다';
COMMENT ON COLUMN admin_actions.status_code IS '결과. 비어 있으면 처리 도중 서버가 멈춘 것이다';

-- +goose Down
DROP TABLE admin_actions;
DROP TABLE login_failures;
DROP TABLE console_permissions;
DROP TABLE login_sessions;
DROP TABLE login_passwords;
DROP TABLE login_accounts;
DROP FUNCTION drop_console_permissions();
DROP TABLE position_permissions;
DROP TABLE positions;
