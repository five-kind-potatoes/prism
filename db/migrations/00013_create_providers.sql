-- +goose Up
-- LLM 공급사. openai와 anthropic의 주소와 형식은 gateway-api의 코드에 있어 base_url이 비어 있다.
-- 관리자가 추가한 공급사는 OpenAI와 같은 형식으로 답해야 한다.
CREATE TABLE providers (
    name       TEXT PRIMARY KEY CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,49}$' AND name NOT IN ('fake', 'fake-claude')),
    base_url   TEXT CHECK (char_length(base_url) <= 300),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((base_url IS NULL) = (name IN ('openai', 'anthropic')))
);

COMMENT ON COLUMN providers.base_url IS '뒤에 /chat/completions를 붙여 부른다. 바꾸면 저장된 키가 다른 곳으로 나갈 수 있어 등록한 뒤에는 바꾸지 않는다';

INSERT INTO providers (name) VALUES ('openai'), ('anthropic');

ALTER TABLE provider_keys
    DROP CONSTRAINT provider_keys_provider_check,
    ADD FOREIGN KEY (provider) REFERENCES providers (name);

-- +goose Down
DELETE FROM provider_keys WHERE provider NOT IN ('openai', 'anthropic');
ALTER TABLE provider_keys
    DROP CONSTRAINT provider_keys_provider_fkey,
    ADD CONSTRAINT provider_keys_provider_check CHECK (provider IN ('openai', 'anthropic'));
DROP TABLE providers;
