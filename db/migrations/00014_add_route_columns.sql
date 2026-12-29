-- +goose Up
-- 난이도 라우터(prism-auto)의 판단. 라우터를 거치지 않은 요청은 비워 둔다.
ALTER TABLE request_logs
    ADD COLUMN requested_alias TEXT,
    ADD COLUMN route_reason    TEXT;

COMMENT ON COLUMN request_logs.requested_alias IS '라우터를 거친 요청이 처음 부른 별칭. 라우터가 고른 별칭은 model_alias에 있다';
COMMENT ON COLUMN request_logs.route_reason IS '라우터가 별칭을 고른 이유. 예: embedding_router, router_fallback';

-- 서버가 꺼져 남은 예약을 기록할 때 쓴다
ALTER TABLE budget_holds
    ADD COLUMN requested_alias TEXT,
    ADD COLUMN route_reason    TEXT;

-- +goose Down
ALTER TABLE budget_holds
    DROP COLUMN requested_alias,
    DROP COLUMN route_reason;
ALTER TABLE request_logs
    DROP COLUMN requested_alias,
    DROP COLUMN route_reason;
