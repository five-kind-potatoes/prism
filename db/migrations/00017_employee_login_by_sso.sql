-- +goose Up
-- 직원은 회사 로그인(SSO)으로만 들어온다. SSO가 없는 회사만 직원 비밀번호를 켠다.
-- 전체 관리자는 언제나 비밀번호로 들어오므로 둘 다 꺼 둘 수 있다.
ALTER TABLE login_settings DROP CONSTRAINT login_settings_check;
ALTER TABLE login_settings ALTER COLUMN is_password_on SET DEFAULT false;

-- 비밀번호로 로그인하던 직원이 있는 곳은 그대로 둔다. 전체 관리자가 콘솔에서 끈다.
UPDATE login_settings SET is_password_on = false
WHERE NOT EXISTS (
    SELECT 1 FROM login_passwords p JOIN login_accounts a ON a.id = p.account_id
    WHERE a.role = 'employee'
);

COMMENT ON COLUMN login_settings.is_password_on IS '직원의 비밀번호 로그인. 끄면 직원의 비밀번호를 지우고, 전체 관리자만 비밀번호로 로그인한다';

-- +goose Down
UPDATE login_settings SET is_password_on = true WHERE NOT is_company_on;
ALTER TABLE login_settings ALTER COLUMN is_password_on SET DEFAULT true;
ALTER TABLE login_settings ADD CONSTRAINT login_settings_check CHECK (is_password_on OR is_company_on);
COMMENT ON COLUMN login_settings.is_password_on IS '끄면 전체 관리자만 비밀번호로 로그인할 수 있다';
