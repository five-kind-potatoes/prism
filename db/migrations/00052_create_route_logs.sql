-- +goose Up
-- prism-auto 요청마다 라우터가 왜 그 모델을 골랐는지 남긴다. 콘솔의 라우팅 기록 화면이 읽는다.
-- 질문과 답변 원문은 담지 않는다. 고른 이유(route_reason)와 실제로 보낸 별칭(model_alias)은 request_logs에 있다
CREATE TABLE route_logs (
    request_id     UUID             PRIMARY KEY REFERENCES request_logs (id) ON DELETE CASCADE,
    picked_alias   TEXT             NOT NULL,
    score          DOUBLE PRECISION,
    threshold      DOUBLE PRECISION,
    factors        JSONB,
    router_version TEXT,
    took_ms        INTEGER          NOT NULL CHECK (took_ms >= 0)
);
COMMENT ON COLUMN route_logs.picked_alias IS '라우터가 고른 별칭. 키의 권한이나 공급사 때문에 실제로 보낸 request_logs.model_alias와 다를 수 있다';
COMMENT ON COLUMN route_logs.score IS '높을수록 저비용 모델로 충분할 가능성이 크다. 라우터가 답하지 않았거나 꺼져 있으면 비어 있다';
COMMENT ON COLUMN route_logs.threshold IS '그때의 기준값. 점수가 이 값 이상이면 저비용이다';
COMMENT ON COLUMN route_logs.factors IS '점수를 움직인 특징의 이름과 크기. 양수는 저비용 쪽. 질문 내용은 없다';
COMMENT ON COLUMN route_logs.took_ms IS '게이트웨이가 라우터의 판단을 기다린 시간';
CREATE INDEX request_logs_auto_idx ON request_logs (created_at DESC) WHERE requested_alias = 'prism-auto';

-- +goose Down
DROP INDEX request_logs_auto_idx;
DROP TABLE route_logs;
