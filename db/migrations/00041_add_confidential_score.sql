-- +goose Up
-- 회사 기밀을 묻는 질문인지 pii-api의 모델이 점수를 매긴다. 막지 않고 기록만 한다.
-- 항목은 콘솔에서 넣는다. 이유는 00040과 같다.
ALTER TABLE request_logs ADD COLUMN confidential_score DOUBLE PRECISION
    CHECK (confidential_score BETWEEN 0 AND 1);
COMMENT ON COLUMN request_logs.confidential_score IS '질문이 회사 기밀인 정도(0~1). 검사하지 않았으면 비어 있다. 질문 원문은 저장하지 않는다';

ALTER TABLE guardrail_items
    DROP CONSTRAINT guardrail_items_built_in_check,
    ADD CONSTRAINT guardrail_items_built_in_check
        CHECK (built_in IN ('rrn', 'card', 'key', 'phone', 'email', 'account', 'passport', 'license', 'password', 'name', 'address', 'confidential'));

-- +goose Down
DELETE FROM guardrail_members WHERE item_id IN (SELECT id FROM guardrail_items WHERE built_in = 'confidential');
DELETE FROM guardrail_items WHERE built_in = 'confidential';
UPDATE guardrails SET version = version + 1;
ALTER TABLE guardrail_items
    DROP CONSTRAINT guardrail_items_built_in_check,
    ADD CONSTRAINT guardrail_items_built_in_check
        CHECK (built_in IN ('rrn', 'card', 'key', 'phone', 'email', 'account', 'passport', 'license', 'password', 'name', 'address'));
ALTER TABLE request_logs DROP COLUMN confidential_score;
