-- +goose Up
-- 이름과 주소를 기본 제공 항목으로 넣을 수 있게 한다. 찾는 일은 pii-api의 모델이 한다.
-- 항목은 여기서 넣지 않는다. 배포하는 동안 이전 버전의 콘솔이 모르는 항목을 읽으면 오류가 난다.
-- 콘솔의 "검사 대상 추가 > 기본 대상"에서 넣는다.
ALTER TABLE guardrail_items
    DROP CONSTRAINT guardrail_items_built_in_check,
    ADD CONSTRAINT guardrail_items_built_in_check
        CHECK (built_in IN ('rrn', 'card', 'key', 'phone', 'email', 'account', 'passport', 'license', 'password', 'name', 'address'));

-- +goose Down
DELETE FROM guardrail_members WHERE item_id IN (SELECT id FROM guardrail_items WHERE built_in IN ('name', 'address'));
DELETE FROM guardrail_items WHERE built_in IN ('name', 'address');
UPDATE guardrails SET version = version + 1;
ALTER TABLE guardrail_items
    DROP CONSTRAINT guardrail_items_built_in_check,
    ADD CONSTRAINT guardrail_items_built_in_check
        CHECK (built_in IN ('rrn', 'card', 'key', 'phone', 'email', 'account', 'passport', 'license', 'password'));
