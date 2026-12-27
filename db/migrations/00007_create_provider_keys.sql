-- +goose Up
-- LLM 공급사의 원본 키. 마스터 키로 암호화한 값만 저장한다. 마스터 키는 DB에 두지 않는다.
CREATE TABLE provider_keys (
    provider      TEXT PRIMARY KEY CHECK (provider IN ('openai', 'anthropic')),
    encrypted_key BYTEA       NOT NULL,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON COLUMN provider_keys.encrypted_key IS 'AES-256-GCM. 앞의 12바이트는 암호화할 때마다 바뀌는 값(nonce)';

-- +goose Down
DROP TABLE provider_keys;
