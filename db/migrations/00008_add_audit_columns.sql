-- +goose Up
ALTER TABLE request_logs
    ADD COLUMN user_id       TEXT,
    ADD COLUMN personal_info JSONB;

COMMENT ON COLUMN request_logs.user_id IS '서비스가 보낸 직원의 내부 ID';
COMMENT ON COLUMN request_logs.personal_info IS '찾은 번호의 종류와 개수. 예: {"전화번호": 2}. 번호 원문은 저장하지 않는다';

-- +goose Down
ALTER TABLE request_logs
    DROP COLUMN user_id,
    DROP COLUMN personal_info;
