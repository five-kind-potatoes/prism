-- +goose Up
-- Prism 키를 폐기하지 않고 잠시 끈다. 이미 발급한 키는 모두 비어 있어 지금처럼 동작한다.
ALTER TABLE api_keys ADD COLUMN disabled_at TIMESTAMPTZ;
COMMENT ON COLUMN api_keys.disabled_at IS '끈 시각. 값이 있는 동안 거부하고, 다시 켜면 비운다';

-- +goose Down
-- 꺼 둔 키가 다시 동작하면 안 되므로 폐기한 키로 바꾼다
UPDATE api_keys SET revoked_at = COALESCE(revoked_at, disabled_at) WHERE disabled_at IS NOT NULL;
ALTER TABLE api_keys DROP COLUMN disabled_at;
