-- +goose Up
-- 검사 항목을 카테고리로 묶어 보이고, 꼭 막을 정보(여권번호, 운전면허번호, 비밀번호)를 기본으로 검사한다.
-- 이미 저장한 처리(막기·가리기·기록만)와 찾는 값은 바꾸지 않는다.
ALTER TABLE guardrail_items
    ADD COLUMN category TEXT NOT NULL DEFAULT '회사 정보'
        CHECK (category IN ('고유식별정보', '금융정보', '연락처', '인증정보', '회사 정보')),
    DROP CONSTRAINT guardrail_items_built_in_check,
    ADD CONSTRAINT guardrail_items_built_in_check
        CHECK (built_in IN ('rrn', 'card', 'key', 'phone', 'email', 'account', 'passport', 'license', 'password'));
COMMENT ON COLUMN guardrail_items.category IS '화면에서 묶어 보이는 이름. 검사에는 쓰지 않는다';

-- 관리자가 같은 이름으로 만든 항목이 있으면 이름에 번호를 붙여 남긴다
UPDATE guardrail_items SET name = name || ' (' || id || ')', version = version + 1 WHERE name = '비밀번호';
INSERT INTO guardrail_items (name, built_in, method, message)
VALUES ('비밀번호', 'password', 'shape', '비밀번호 삭제 후 다시 질문');

UPDATE guardrail_items SET category = CASE
    WHEN built_in IN ('rrn', 'passport', 'license') THEN '고유식별정보'
    WHEN built_in IN ('card', 'account') THEN '금융정보'
    WHEN built_in IN ('phone', 'email') THEN '연락처'
    ELSE '인증정보' END
WHERE built_in IS NOT NULL;

-- 여권번호와 운전면허번호는 아무 데도 담지 않았을 때만 "개인정보"의 주민등록번호 뒤에 담는다
UPDATE guardrail_members SET position = position * 10
WHERE guardrail_id = (SELECT id FROM guardrails WHERE name = '개인정보');
INSERT INTO guardrail_members (guardrail_id, item_id, position, action)
SELECT g.id, i.id,
       COALESCE((SELECT position FROM guardrail_members m JOIN guardrail_items r ON r.id = m.item_id
                 WHERE m.guardrail_id = g.id AND r.built_in = 'rrn'), 0)
       + CASE i.built_in WHEN 'passport' THEN 1 ELSE 2 END,
       'block'
FROM guardrails g, guardrail_items i
WHERE g.name = '개인정보' AND i.built_in IN ('passport', 'license')
  AND NOT EXISTS (SELECT 1 FROM guardrail_members m WHERE m.item_id = i.id);

-- 비밀번호는 비밀 키와 함께 "인증정보"로 묶는다. 비밀 키는 "회사 기밀"에서 처리 그대로 옮긴다
INSERT INTO guardrails (name) SELECT '인증정보'
WHERE NOT EXISTS (SELECT 1 FROM guardrails WHERE name = '인증정보');
INSERT INTO guardrail_members (guardrail_id, item_id, position, action)
SELECT g.id, i.id, 1000, 'block' FROM guardrails g, guardrail_items i
WHERE g.name = '인증정보' AND i.built_in = 'password';
UPDATE guardrail_members m SET guardrail_id = g.id, position = 1001
FROM guardrails g, guardrails old, guardrail_items i
WHERE g.name = '인증정보' AND old.name = '회사 기밀' AND i.built_in = 'key'
  AND m.guardrail_id = old.id AND m.item_id = i.id
  AND NOT EXISTS (SELECT 1 FROM guardrail_members two WHERE two.guardrail_id = g.id AND two.item_id = i.id);

UPDATE guardrails SET version = version + 1, updated_at = now()
WHERE name IN ('개인정보', '회사 기밀', '인증정보');

-- +goose Down
-- 여권번호와 운전면허번호는 담은 채로 둔다. 전 버전도 검사할 수 있다
INSERT INTO guardrail_members (guardrail_id, item_id, position, action)
SELECT old.id, m.item_id, 0, m.action
FROM guardrails old, guardrail_members m
JOIN guardrails g ON g.id = m.guardrail_id JOIN guardrail_items i ON i.id = m.item_id
WHERE old.name = '회사 기밀' AND g.name = '인증정보' AND i.built_in = 'key'
ON CONFLICT DO NOTHING;
DELETE FROM guardrail_members WHERE item_id = (SELECT id FROM guardrail_items WHERE built_in = 'password');
DELETE FROM guardrail_items WHERE built_in = 'password';
-- 비밀 키를 돌려보낸 뒤 다른 항목이 없으면 묶음도 지운다
DELETE FROM guardrails g WHERE name = '인증정보'
  AND EXISTS (SELECT 1 FROM guardrails WHERE name = '회사 기밀')
  AND NOT EXISTS (
      SELECT 1 FROM guardrail_members m JOIN guardrail_items i ON i.id = m.item_id
      WHERE m.guardrail_id = g.id AND i.built_in IS DISTINCT FROM 'key');
UPDATE guardrails SET version = version + 1;
ALTER TABLE guardrail_items
    DROP COLUMN category,
    DROP CONSTRAINT guardrail_items_built_in_check,
    ADD CONSTRAINT guardrail_items_built_in_check
        CHECK (built_in IN ('rrn', 'card', 'key', 'phone', 'email', 'account', 'passport', 'license'));
