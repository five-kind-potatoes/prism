-- +goose Up
-- MCP 도구를 부를 때도 pii-api의 모델이 기밀 점수를 매긴다. 막지 않고 기록만 한다.
ALTER TABLE mcp_call_logs ADD COLUMN confidential_score DOUBLE PRECISION
    CHECK (confidential_score BETWEEN 0 AND 1);
COMMENT ON COLUMN mcp_call_logs.confidential_score IS '도구에 보낸 값과 도구의 결과가 회사 기밀인 정도(0~1) 중 높은 것. 검사하지 않았으면 비어 있다. 원문은 저장하지 않는다';

-- +goose Down
ALTER TABLE mcp_call_logs DROP COLUMN confidential_score;
