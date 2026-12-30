-- +goose Up
-- Prism이 호출할 수 있는 실제 모델과 요금. 요금은 토큰 100만 개당 달러다.
CREATE TABLE models (
    id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    provider          TEXT           NOT NULL,
    name              TEXT           NOT NULL,
    input_price       NUMERIC(12, 6) NOT NULL CHECK (input_price >= 0),
    cached_price      NUMERIC(12, 6) NOT NULL CHECK (cached_price >= 0),
    cache_write_price NUMERIC(12, 6) NOT NULL CHECK (cache_write_price >= 0),
    output_price      NUMERIC(12, 6) NOT NULL CHECK (output_price >= 0),
    long_over         INTEGER        CHECK (long_over > 0),
    long_input_rate   NUMERIC(6, 3)  NOT NULL DEFAULT 1 CHECK (long_input_rate > 0),
    long_output_rate  NUMERIC(6, 3)  NOT NULL DEFAULT 1 CHECK (long_output_rate > 0),
    created_at        TIMESTAMPTZ    NOT NULL DEFAULT now(),
    UNIQUE (provider, name)
);

COMMENT ON COLUMN models.cached_price IS '공급사 캐시에서 읽은 입력의 요금';
COMMENT ON COLUMN models.cache_write_price IS '공급사 캐시에 저장한 입력의 요금';
COMMENT ON COLUMN models.long_over IS '입력이 이 토큰 수를 넘으면 요청 전체에 long_*_rate 배수를 곱한다. 비어 있으면 적용하지 않는다';

-- 서비스가 부르는 이름. 어떤 모델에 연결할지는 관리자가 바꾼다.
CREATE TABLE model_aliases (
    alias      TEXT PRIMARY KEY CHECK (char_length(alias) BETWEEN 1 AND 100),
    model_id   BIGINT      NOT NULL REFERENCES models (id),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 가짜 LLM의 요금은 비용 계산을 확인하기 위해 지어낸 값이다.
-- gpt-6-luna 요금 출처: https://developers.openai.com/api/docs/models/gpt-6-luna (2026-12-28 확인)
INSERT INTO models (provider, name, input_price, cached_price, cache_write_price, output_price, long_over, long_input_rate, long_output_rate)
VALUES ('fake', 'fake-model', 1, 1, 1, 2, NULL, 1, 1),
       ('openai', 'gpt-6-luna', 0.10, 0.01, 0.125, 0.50, 272000, 2, 1.5);

INSERT INTO model_aliases (alias, model_id)
SELECT v.alias, models.id
FROM (VALUES ('prism-fake', 'fake', 'fake-model'),
             ('prism-fast', 'openai', 'gpt-6-luna')) AS v (alias, provider, name)
JOIN models ON models.provider = v.provider AND models.name = v.name;

-- +goose Down
DROP TABLE model_aliases;
DROP TABLE models;
