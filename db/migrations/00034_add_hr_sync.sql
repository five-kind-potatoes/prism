-- +goose Up
-- 인사 시스템의 조직도와 직원 명단을 파일로 받은 시각. 있으면 콘솔에서 바꿀 수 없다.
ALTER TABLE teams ADD COLUMN hr_synced_at TIMESTAMPTZ;
ALTER TABLE login_accounts ADD COLUMN hr_synced_at TIMESTAMPTZ;

COMMENT ON COLUMN teams.hr_synced_at IS '조직도 파일로 받은 시각. 비어 있으면 콘솔에서 등록한 조직이다. 이름과 위 조직은 파일을 다시 올려야 바뀐다';
COMMENT ON COLUMN login_accounts.hr_synced_at IS '직원 명단 파일로 받은 시각. 비어 있으면 콘솔에서 등록한 계정이다. 이메일, 팀, 직위는 파일을 다시 올려야 바뀐다';

-- +goose Down
ALTER TABLE login_accounts DROP COLUMN hr_synced_at;
ALTER TABLE teams DROP COLUMN hr_synced_at;
