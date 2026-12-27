-- +goose Up
-- AI 요청 기록. 요청이 끝난 뒤 한 줄씩 저장한다.
-- 질문과 답변 원문에는 개인정보가 있을 수 있어 저장하지 않는다.
CREATE TABLE request_logs (
    id             UUID PRIMARY KEY,
    team_id        BIGINT      NOT NULL REFERENCES teams (id),
    api_key_id     BIGINT      NOT NULL REFERENCES api_keys (id),
    task_name      TEXT,
    prompt_version TEXT,
    model_alias    TEXT        NOT NULL,
    provider       TEXT,
    provider_model TEXT,
    is_streaming   BOOLEAN     NOT NULL,
    status_code    INTEGER     NOT NULL,
    error_code     TEXT,
    input_tokens   INTEGER CHECK (input_tokens >= 0),
    output_tokens  INTEGER CHECK (output_tokens >= 0),
    cost_usd       NUMERIC(14, 8) CHECK (cost_usd >= 0),
    first_token_ms INTEGER CHECK (first_token_ms >= 0),
    latency_ms     INTEGER     NOT NULL CHECK (latency_ms >= 0),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON COLUMN request_logs.id IS '요청 ID. Gateway가 만들어 응답에도 함께 보낸다';
COMMENT ON COLUMN request_logs.task_name IS '서비스가 보낸 업무 이름';
COMMENT ON COLUMN request_logs.prompt_version IS '서비스가 보낸 프롬프트 버전';
COMMENT ON COLUMN request_logs.model_alias IS '서비스가 요청한 모델 이름';
COMMENT ON COLUMN request_logs.provider_model IS '실제로 호출한 모델. 호출 전에 실패하면 비어 있다';
COMMENT ON COLUMN request_logs.cost_usd IS '비용(달러). 계산할 수 없으면 0이 아니라 비워 둔다';
COMMENT ON COLUMN request_logs.first_token_ms IS '첫 글자까지 걸린 시간. 스트리밍 답변에만 있다';

-- 팀별 기간 조회와 비용 집계에 쓴다
CREATE INDEX request_logs_team_created_idx ON request_logs (team_id, created_at DESC);

-- +goose Down
DROP TABLE request_logs;
