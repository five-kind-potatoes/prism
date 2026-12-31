-- +goose Up
-- 뜻이 같은 질문에 저장한 답변을 다시 보내는 시맨틱 캐시. 질문의 뜻은 router-api가 숫자 384개로 바꾼다.
-- AWS RDS에서는 rds_superuser만 처음 설치할 수 있다. 이미 설치되어 있으면 아무 일도 하지 않는다
CREATE EXTENSION IF NOT EXISTS vector;

ALTER TABLE services ADD COLUMN cache_on BOOLEAN NOT NULL DEFAULT false;
COMMENT ON COLUMN services.cache_on IS '저장한 답변을 다시 쓸지. 질문과 답변을 저장하므로 전체 관리자가 켤 때만 쓴다';

CREATE TABLE answer_cache (
    id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    service_id BIGINT         NOT NULL REFERENCES services (id) ON DELETE CASCADE,
    team_id    BIGINT         NOT NULL REFERENCES teams (id) ON DELETE CASCADE,
    scope      BYTEA          NOT NULL,
    question   TEXT           NOT NULL,
    embedding  vector(384)    NOT NULL,
    answer     TEXT           NOT NULL,
    alias      TEXT           NOT NULL,
    model_id   BIGINT         NOT NULL REFERENCES models (id) ON DELETE CASCADE,
    cost_usd   NUMERIC(16, 8) NOT NULL CHECK (cost_usd >= 0),
    created_at TIMESTAMPTZ    NOT NULL DEFAULT now(),
    UNIQUE (service_id, team_id, scope, question)
);
-- 기간이 지난 답변을 지울 때 쓴다
CREATE INDEX answer_cache_created_idx ON answer_cache (created_at);

COMMENT ON TABLE answer_cache IS '다시 쓸 답변. 개인정보가 발견된 질문은 넣지 않고, 30일이 지나면 게이트웨이가 지운다';
COMMENT ON COLUMN answer_cache.team_id IS '돈을 낸 팀. 다른 팀에는 보내지 않는다';
COMMENT ON COLUMN answer_cache.scope IS '부른 별칭, 시스템 지시문, 참고 자료, 옵션의 SHA-256. 하나라도 다르면 다시 쓰지 않는다';
COMMENT ON COLUMN answer_cache.model_id IS '답한 모델. 별칭이 다른 모델로 바뀌면 다시 쓰지 않는다';
COMMENT ON COLUMN answer_cache.cost_usd IS '이 답변을 만들 때 든 비용. 다시 쓸 때마다 아낀 금액으로 센다';

ALTER TABLE request_logs
    ADD COLUMN cache_saved_usd  NUMERIC(16, 8),
    ADD COLUMN cache_similarity REAL;
COMMENT ON COLUMN request_logs.cache_saved_usd IS '저장한 답변을 보내 아낀 금액. 비어 있으면 저장한 답변을 쓰지 않았다';
COMMENT ON COLUMN request_logs.cache_similarity IS '저장한 질문과 얼마나 비슷했는지. 1이면 같다';

-- +goose Down
ALTER TABLE request_logs DROP COLUMN cache_saved_usd, DROP COLUMN cache_similarity;
DROP TABLE answer_cache;
ALTER TABLE services DROP COLUMN cache_on;
