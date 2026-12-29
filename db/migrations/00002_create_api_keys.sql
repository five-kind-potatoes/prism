-- +goose Up
-- Prism이 서비스에 발급하는 키. 원문은 저장하지 않는다.
CREATE TABLE api_keys (
    id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    team_id    BIGINT      NOT NULL REFERENCES teams (id),
    name       TEXT        NOT NULL,
    key_prefix TEXT        NOT NULL,
    key_hash   BYTEA       NOT NULL UNIQUE CHECK (octet_length(key_hash) = 32),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (team_id, name)
);

COMMENT ON COLUMN api_keys.name IS '키를 쓰는 서비스 이름';
COMMENT ON COLUMN api_keys.key_prefix IS '화면에서 키를 구분하기 위한 앞부분';
COMMENT ON COLUMN api_keys.key_hash IS '키 원문의 SHA-256 해시';

-- +goose Down
DROP TABLE api_keys;
