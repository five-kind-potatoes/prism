-- +goose Up
-- 직원이 챗봇 화면에서 본인 키를 직접 발급할 수 있는 팀. 콘솔에서 팀마다 켠다.
ALTER TABLE teams ADD COLUMN allows_own_keys BOOLEAN NOT NULL DEFAULT false;
COMMENT ON COLUMN teams.allows_own_keys IS 'true면 이 팀의 직원이 본인 키를 직접 발급하고 교체한다';

-- 직원마다 키 이름을 정하므로, 같은 팀의 두 직원이 같은 이름을 쓸 수 있게 한다. 서비스의 키는 전과 같다.
DROP INDEX api_keys_current_name_idx;
CREATE UNIQUE INDEX api_keys_current_name_idx ON api_keys (team_id, name, account_id) NULLS NOT DISTINCT
    WHERE revoked_at IS NULL AND replaced_at IS NULL;
CREATE INDEX api_keys_account_idx ON api_keys (account_id) WHERE account_id IS NOT NULL;

-- +goose Down
-- 같은 팀의 두 직원이 같은 이름의 키를 쓰고 있으면 실패한다. 먼저 이름을 바꿔야 한다
DROP INDEX api_keys_account_idx;
DROP INDEX api_keys_current_name_idx;
CREATE UNIQUE INDEX api_keys_current_name_idx ON api_keys (team_id, name)
    WHERE revoked_at IS NULL AND replaced_at IS NULL;
ALTER TABLE teams DROP COLUMN allows_own_keys;
