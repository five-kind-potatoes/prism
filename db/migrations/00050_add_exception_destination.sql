-- +goose Up
-- 보안 관리자가 예외를 승인할 때, 승인한 정보가 든 질문을 사내 AI와 외부 AI 중 어디로 보낼지 고른다.
-- 고르는 칸이 생기기 전에 승인한 예외는 회사 밖으로 나가지 않게 사내 AI로 둔다.
ALTER TABLE security_exceptions ADD COLUMN sends_to TEXT CHECK (sends_to IN ('internal', 'external'));
COMMENT ON COLUMN security_exceptions.sends_to IS '승인하면서 고른 보낼 곳. internal은 사내 AI, external은 외부 AI. 승인했는데 비어 있으면 게이트웨이는 사내 AI로 본다';
UPDATE security_exceptions SET sends_to = 'internal' WHERE status = 'approved';

-- 예외 덕분에 가리지 않고 보낸 질문을 나중에 찾을 수 있게 한다
ALTER TABLE request_logs ADD COLUMN exception_ids BIGINT[];
COMMENT ON COLUMN request_logs.exception_ids IS '이 질문을 통과시킨 보안 예외(security_exceptions.id). 예외를 쓰지 않았으면 비어 있다';

-- +goose Down
ALTER TABLE request_logs DROP COLUMN exception_ids;
ALTER TABLE security_exceptions DROP COLUMN sends_to;
