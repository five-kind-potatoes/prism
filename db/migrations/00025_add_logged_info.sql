-- +goose Up
-- 가드레일에서 "기록만"으로 정한 항목에 걸린 값. 막거나 가린 personal_info와 섞이지 않게 따로 둔다.
ALTER TABLE request_logs ADD COLUMN logged_info JSONB;

COMMENT ON COLUMN request_logs.logged_info IS '그대로 보내고 기록만 한 값의 종류와 개수. 예: {"고객번호": 2}. 값 원문은 저장하지 않는다';

-- +goose Down
ALTER TABLE request_logs DROP COLUMN logged_info;
