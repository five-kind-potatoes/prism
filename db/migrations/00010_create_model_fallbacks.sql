-- +goose Up
-- 원래 모델이 실패했을 때 쓸 모델과 순서. position이 작은 것부터 쓴다.
CREATE TABLE model_fallbacks (
    alias     TEXT    NOT NULL REFERENCES model_aliases (alias) ON DELETE CASCADE,
    task_name TEXT    NOT NULL DEFAULT '',
    position  INTEGER NOT NULL CHECK (position > 0),
    model_id  BIGINT  NOT NULL REFERENCES models (id),
    PRIMARY KEY (alias, task_name, position),
    UNIQUE (alias, task_name, model_id)
);

COMMENT ON COLUMN model_fallbacks.task_name IS '이 업무에만 쓰는 순서. 빈 글자는 그 별칭의 기본 순서다';

-- 장애 전환을 자동으로 점검할 때(e2e/check.py) 고장 내는 가짜 모델. 다른 점검에 영향을 주지 않게 따로 둔다
INSERT INTO models (provider, name, input_price, cached_price, cache_write_price, output_price)
VALUES ('fake', 'fake-broken-model', 1, 1, 1, 2);

-- +goose Down
DROP TABLE model_fallbacks;
DELETE FROM models WHERE provider = 'fake' AND name = 'fake-broken-model';
