-- +goose Up
-- 재무 시스템(SAP 등)에서 정한 예산을 파일로 받은 시각. 있으면 콘솔에서 금액을 바꿀 수 없다.
ALTER TABLE teams ADD COLUMN budget_synced_at TIMESTAMPTZ;

COMMENT ON COLUMN teams.budget_synced_at IS '예산을 파일로 받은 시각. 비어 있으면 콘솔에서 정한 예산이다. 금액은 파일을 다시 올려야 바뀐다';

-- +goose Down
ALTER TABLE teams DROP COLUMN budget_synced_at;
