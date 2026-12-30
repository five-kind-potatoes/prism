-- +goose Up
-- 징계나 휴직처럼 기간이 정해진 사용 중지. 마지막 날이 지나면 따로 풀지 않아도 다시 로그인할 수 있다.
-- 사유는 인사 정보라서 여기에 저장하지 않는다.
ALTER TABLE login_accounts ADD COLUMN suspended_through DATE;
ALTER TABLE login_accounts ADD CONSTRAINT login_accounts_suspension_check
    CHECK (suspended_through IS NULL OR NOT is_active);

COMMENT ON COLUMN login_accounts.is_active IS 'false면 로그인할 수 없다. 단, suspended_through가 지났으면 다시 할 수 있다';
COMMENT ON COLUMN login_accounts.suspended_through IS '사용 중지의 마지막 날(한국 시각). 비어 있으면 전체 관리자가 풀 때까지';

-- +goose Down
-- 기간이 지나 다시 쓰던 계정이 막히지 않게 먼저 켠다
UPDATE login_accounts SET is_active = true, suspended_through = NULL
WHERE suspended_through < (now() AT TIME ZONE 'Asia/Seoul')::date;
ALTER TABLE login_accounts DROP CONSTRAINT login_accounts_suspension_check;
ALTER TABLE login_accounts DROP COLUMN suspended_through;
COMMENT ON COLUMN login_accounts.is_active IS NULL;
