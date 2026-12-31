-- +goose Up
-- 인사 시스템의 조직 코드로 조직을 찾는다. 이름이 바뀌어도 예산, 키, 사용 기록이 이어진다.
ALTER TABLE teams ADD COLUMN code TEXT UNIQUE;
-- 인사 시스템에서 사라진 조직과 직원. 지난 비용을 알 수 있게 지우지 않고 표시만 한다.
ALTER TABLE teams ADD COLUMN closed_at TIMESTAMPTZ;
ALTER TABLE login_accounts ADD COLUMN left_at TIMESTAMPTZ;

COMMENT ON COLUMN teams.code IS '인사 시스템의 조직 코드. 비어 있으면 콘솔에서 등록한 조직이다';
COMMENT ON COLUMN teams.closed_at IS '조직도 파일에서 빠져 없어진 조직으로 처리한 시각';
COMMENT ON COLUMN login_accounts.left_at IS '직원 명단 파일에서 빠져 퇴사 처리한 시각. 이때 계정도 중지한다';

-- +goose Down
ALTER TABLE login_accounts DROP COLUMN left_at;
ALTER TABLE teams DROP COLUMN closed_at;
ALTER TABLE teams DROP COLUMN code;
