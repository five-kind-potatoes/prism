-- +goose Up
-- 회사 로그인에서 받은 이메일로 직원을 찾을 때 쓴다.
ALTER TABLE login_accounts ADD COLUMN email TEXT UNIQUE CHECK (email = lower(email));

-- 로그인 방식. 전체 관리자가 콘솔에서 바꾼다. 줄은 하나만 있다.
CREATE TABLE login_settings (
    id                BOOLEAN     PRIMARY KEY DEFAULT true CHECK (id),
    is_password_on    BOOLEAN     NOT NULL DEFAULT true,
    is_company_on     BOOLEAN     NOT NULL DEFAULT false,
    issuer            TEXT,
    client_id         TEXT,
    encrypted_secret  BYTEA,
    match_by          TEXT        NOT NULL DEFAULT 'email' CHECK (match_by IN ('email', 'employee_no')),
    employee_no_claim TEXT        NOT NULL DEFAULT 'employee_no',
    tested_at         TIMESTAMPTZ,
    test_value        TEXT,
    CHECK (is_password_on OR is_company_on),
    CHECK (NOT is_company_on OR tested_at IS NOT NULL),
    CHECK (tested_at IS NULL OR (issuer IS NOT NULL AND client_id IS NOT NULL))
);
INSERT INTO login_settings DEFAULT VALUES;

COMMENT ON COLUMN login_settings.is_password_on IS '끄면 전체 관리자만 비밀번호로 로그인할 수 있다';
COMMENT ON COLUMN login_settings.issuer IS '회사 로그인 주소(OIDC issuer)';
COMMENT ON COLUMN login_settings.encrypted_secret IS 'Client Secret. PROVIDER_KEY_SECRET으로 암호화한다. 비밀 값이 없는 연결이면 비어 있다';
COMMENT ON COLUMN login_settings.employee_no_claim IS '사번으로 찾을 때, 회사가 보낸 정보에서 사번이 들어 있는 항목의 이름';
COMMENT ON COLUMN login_settings.tested_at IS '연결 시험을 통과한 시각. 연결 정보를 바꾸면 비운다';
COMMENT ON COLUMN login_settings.test_value IS '시험할 때 회사가 보낸 이메일이나 사번';

-- 직원과 회사 계정의 연결. 처음 로그인할 때 이메일이나 사번으로 찾아 남기고, 다음부터는 이것으로 찾는다.
-- 회사에서 이메일을 다른 사람이 물려받아도 그 사람이 이 계정으로 들어오지 못한다.
CREATE TABLE company_logins (
    issuer     TEXT   NOT NULL,
    subject    TEXT   NOT NULL,
    account_id BIGINT NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    PRIMARY KEY (issuer, subject),
    UNIQUE (issuer, account_id)
);

COMMENT ON COLUMN company_logins.subject IS '회사가 직원마다 정한 고유 번호(OIDC sub). 바뀌지 않는다';

-- 회사 로그인 화면으로 보낸 뒤 돌아오기를 기다리는 시도. 한 번 쓰면 지운다.
CREATE TABLE company_login_tries (
    state_hash    BYTEA       PRIMARY KEY,
    app           TEXT        NOT NULL CHECK (app IN ('console', 'chat')),
    tester_id     BIGINT      REFERENCES login_accounts (id) ON DELETE CASCADE,
    nonce         TEXT        NOT NULL,
    code_verifier TEXT        NOT NULL,
    expires_at    TIMESTAMPTZ NOT NULL
);

COMMENT ON COLUMN company_login_tries.tester_id IS '연결 시험이면 시험하는 전체 관리자. 로그인이면 비어 있다';

-- +goose Down
DROP TABLE company_login_tries;
DROP TABLE company_logins;
DROP TABLE login_settings;
ALTER TABLE login_accounts DROP COLUMN email;
