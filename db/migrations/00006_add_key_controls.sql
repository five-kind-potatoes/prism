-- +goose Up
-- Prism 키의 만료, 폐기, 교체, 모델 제한. 이미 발급한 키는 모두 비어 있어 지금처럼 동작한다.
ALTER TABLE api_keys
    ADD COLUMN expires_at      TIMESTAMPTZ,
    ADD COLUMN revoked_at      TIMESTAMPTZ,
    ADD COLUMN replaced_at     TIMESTAMPTZ,
    ADD COLUMN allowed_aliases TEXT[] CHECK (cardinality(allowed_aliases) > 0);

COMMENT ON COLUMN api_keys.expires_at IS '이 시각부터 거부한다. 비어 있으면 만료되지 않는다';
COMMENT ON COLUMN api_keys.revoked_at IS '폐기한 시각. 값이 있으면 거부한다';
COMMENT ON COLUMN api_keys.replaced_at IS '새 키로 교체한 시각. expires_at까지는 새 키와 함께 동작한다';
COMMENT ON COLUMN api_keys.allowed_aliases IS '쓸 수 있는 별칭. 비어 있으면 모두 쓸 수 있다';

-- 교체하는 동안에는 같은 이름의 키가 둘이다. 지금 쓰는 키끼리만 이름이 겹치지 않게 한다
ALTER TABLE api_keys DROP CONSTRAINT api_keys_team_id_name_key;
CREATE UNIQUE INDEX api_keys_current_name_idx ON api_keys (team_id, name)
    WHERE revoked_at IS NULL AND replaced_at IS NULL;

-- +goose Down
-- 폐기하거나 교체한 키가 새 키와 이름이 같으면 실패한다. 먼저 이름을 바꿔야 한다
ALTER TABLE api_keys ADD CONSTRAINT api_keys_team_id_name_key UNIQUE (team_id, name);
DROP INDEX api_keys_current_name_idx;
ALTER TABLE api_keys
    DROP COLUMN expires_at,
    DROP COLUMN revoked_at,
    DROP COLUMN replaced_at,
    DROP COLUMN allowed_aliases;
