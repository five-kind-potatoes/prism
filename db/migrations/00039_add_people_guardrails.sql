-- +goose Up
-- 이름과 주소를 기본 제공 항목에 더한다. 찾는 일은 pii-api의 모델이 한다.
-- pii-api가 없는 서버의 질문이 막히지 않게 가드레일에는 담지 않는다. 콘솔에서 담으면 검사를 시작한다.
ALTER TABLE guardrail_items
    DROP CONSTRAINT guardrail_items_built_in_check,
    ADD CONSTRAINT guardrail_items_built_in_check
        CHECK (built_in IN ('rrn', 'card', 'key', 'phone', 'email', 'account', 'passport', 'license', 'password', 'name', 'address'));

-- 관리자가 같은 이름으로 만든 항목이 있으면 이름에 번호를 붙여 남긴다
UPDATE guardrail_items SET name = name || ' (' || id || ')', version = version + 1 WHERE name IN ('이름', '주소');
INSERT INTO guardrail_items (name, built_in, method, category, message)
VALUES ('이름', 'name', 'shape', '연락처', '이름 삭제 후 다시 질문'),
       ('주소', 'address', 'shape', '연락처', '주소 삭제 후 다시 질문');

-- +goose Down
DELETE FROM guardrail_members WHERE item_id IN (SELECT id FROM guardrail_items WHERE built_in IN ('name', 'address'));
DELETE FROM guardrail_items WHERE built_in IN ('name', 'address');
UPDATE guardrails SET version = version + 1;
ALTER TABLE guardrail_items
    DROP CONSTRAINT guardrail_items_built_in_check,
    ADD CONSTRAINT guardrail_items_built_in_check
        CHECK (built_in IN ('rrn', 'card', 'key', 'phone', 'email', 'account', 'passport', 'license', 'password'));
