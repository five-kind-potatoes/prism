-- +goose Up
-- 회사 로그인(SSO)이 없는 회사가 쓰는 구글, 마이크로소프트 로그인. 전체 관리자가 콘솔에서 연결한다.
CREATE TABLE social_logins (
    provider            TEXT        PRIMARY KEY CHECK (provider IN ('google', 'microsoft')),
    is_on               BOOLEAN     NOT NULL DEFAULT false,
    client_id           TEXT,
    encrypted_secret    BYTEA,
    company             TEXT,
    is_personal_allowed BOOLEAN     NOT NULL DEFAULT false,
    tested_at           TIMESTAMPTZ,
    test_value          TEXT,
    CHECK (NOT is_on OR tested_at IS NOT NULL),
    CHECK (tested_at IS NULL OR (client_id IS NOT NULL AND encrypted_secret IS NOT NULL)),
    CHECK (provider = 'google' OR NOT is_personal_allowed)
);
INSERT INTO social_logins (provider) VALUES ('google'), ('microsoft');

COMMENT ON COLUMN social_logins.company IS '우리 회사 계정인지 확인하는 값. 구글은 회사 도메인, 마이크로소프트는 테넌트 ID';
COMMENT ON COLUMN social_logins.is_personal_allowed IS '회사 도메인이 아닌 개인 Gmail도 받는다. 구글만 켤 수 있다';
COMMENT ON COLUMN social_logins.encrypted_secret IS 'Client Secret. PROVIDER_KEY_SECRET으로 암호화한다';
COMMENT ON COLUMN social_logins.tested_at IS '연결 시험을 통과한 시각. 연결 정보를 바꾸면 비운다';

-- 어느 로그인 화면으로 보냈는지. 돌아오는 주소는 모두 같아서 여기에 적어 둔다.
ALTER TABLE company_login_tries ADD COLUMN provider TEXT NOT NULL DEFAULT 'company'
    CHECK (provider IN ('company', 'google', 'microsoft'));

-- +goose Down
DELETE FROM company_login_tries WHERE provider <> 'company';
ALTER TABLE company_login_tries DROP COLUMN provider;
DROP TABLE social_logins;
