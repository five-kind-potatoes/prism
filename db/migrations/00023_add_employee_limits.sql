-- +goose Up
-- 직원의 한 달 한도. 돈은 직원의 팀 예산에서 나가고, 한도는 한 명이 팀 예산을 다 쓰지 않게 막는다.
ALTER TABLE teams
    ADD COLUMN default_user_limit_usd NUMERIC(14, 6) CHECK (default_user_limit_usd >= 0);
ALTER TABLE login_accounts
    ADD COLUMN monthly_limit_usd NUMERIC(14, 6) CHECK (monthly_limit_usd >= 0);

COMMENT ON COLUMN teams.default_user_limit_usd IS '한도를 따로 정하지 않은 팀원의 한 달 한도(달러). 비어 있으면 한도가 없다';
COMMENT ON COLUMN login_accounts.monthly_limit_usd IS '이 직원의 한 달 한도(달러). 비어 있으면 팀의 기본 한도를 쓴다';

-- 직원마다 한 달 동안 쓴 금액과 예약한 금액. 한도가 없는 직원도 센다
CREATE TABLE account_budget_months (
    account_id BIGINT         NOT NULL REFERENCES login_accounts (id),
    month      DATE           NOT NULL,
    spent_usd  NUMERIC(16, 8) NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
    held_usd   NUMERIC(16, 8) NOT NULL DEFAULT 0 CHECK (held_usd >= 0),
    PRIMARY KEY (account_id, month)
);

COMMENT ON COLUMN account_budget_months.month IS '한국 시간으로 그 달의 1일';
COMMENT ON COLUMN account_budget_months.held_usd IS '이 직원과 달의 budget_holds를 더한 값';

ALTER TABLE budget_holds
    ADD COLUMN account_id BIGINT,
    ADD FOREIGN KEY (account_id, month) REFERENCES account_budget_months (account_id, month);

ALTER TABLE request_logs ADD COLUMN account_id BIGINT REFERENCES login_accounts (id);
CREATE INDEX request_logs_account_idx ON request_logs (account_id, created_at) WHERE account_id IS NOT NULL;

COMMENT ON COLUMN request_logs.account_id IS '이 요청의 금액을 한도에 센 직원. 서비스를 운영하는 팀이 낸 요청은 비어 있다. user_id는 서비스가 보낸 글자 그대로다';

-- 직원 한 명이 쓰는 키(Claude Code 등). 챗봇처럼 서비스가 쓰는 키는 비어 있다
ALTER TABLE api_keys ADD COLUMN account_id BIGINT REFERENCES login_accounts (id);

COMMENT ON COLUMN api_keys.account_id IS '이 키를 쓰는 직원. 있으면 요청에 적힌 사번보다 이 값을 믿고, 비용은 이 직원의 팀이 낸다';

-- +goose Down
ALTER TABLE api_keys DROP COLUMN account_id;
ALTER TABLE request_logs DROP COLUMN account_id;
ALTER TABLE budget_holds DROP COLUMN account_id;
DROP TABLE account_budget_months;
ALTER TABLE login_accounts DROP COLUMN monthly_limit_usd;
ALTER TABLE teams DROP COLUMN default_user_limit_usd;
