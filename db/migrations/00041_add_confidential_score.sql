-- +goose Up
-- 회사 기밀을 묻는 질문인지 pii-api의 모델이 점수를 매긴다. 막지 않고 기록만 한다.
-- 가드레일에 담지 않으면 검사하지 않는다.
ALTER TABLE request_logs ADD COLUMN confidential_score DOUBLE PRECISION
    CHECK (confidential_score BETWEEN 0 AND 1);
COMMENT ON COLUMN request_logs.confidential_score IS '질문이 회사 기밀인 정도(0~1). 검사하지 않았으면 비어 있다. 질문 원문은 저장하지 않는다';

ALTER TABLE guardrail_items
    DROP CONSTRAINT guardrail_items_built_in_check,
    ADD CONSTRAINT guardrail_items_built_in_check
        CHECK (built_in IN ('rrn', 'card', 'key', 'phone', 'email', 'account', 'passport', 'license', 'password', 'name', 'address', 'confidential'));

-- 관리자가 같은 이름으로 만든 항목이 있으면 이름에 번호를 붙여 남긴다
UPDATE guardrail_items SET name = name || ' (' || id || ')', version = version + 1 WHERE name = '기밀 질문';
INSERT INTO guardrail_items (name, built_in, method, category, message)
VALUES ('기밀 질문', 'confidential', 'shape', '회사 정보', '기밀 내용 삭제 후 다시 질문');

-- +goose Down
DELETE FROM guardrail_members WHERE item_id IN (SELECT id FROM guardrail_items WHERE built_in = 'confidential');
DELETE FROM guardrail_items WHERE built_in = 'confidential';
UPDATE guardrails SET version = version + 1;
ALTER TABLE guardrail_items
    DROP CONSTRAINT guardrail_items_built_in_check,
    ADD CONSTRAINT guardrail_items_built_in_check
        CHECK (built_in IN ('rrn', 'card', 'key', 'phone', 'email', 'account', 'passport', 'license', 'password', 'name', 'address'));
ALTER TABLE request_logs DROP COLUMN confidential_score;
