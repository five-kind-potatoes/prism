-- +goose Up
-- 항목을 한 번 만들어 여러 가드레일에 담는다. 찾는 값은 항목에, 막기·가리기·기록만은 가드레일마다 둔다.
CREATE TABLE guardrail_members (
    guardrail_id BIGINT NOT NULL REFERENCES guardrails (id) ON DELETE CASCADE,
    item_id      BIGINT NOT NULL REFERENCES guardrail_items (id),
    position     INT    NOT NULL,
    action       TEXT   NOT NULL CHECK (action IN ('block', 'mask', 'log')),
    PRIMARY KEY (guardrail_id, item_id)
);
CREATE INDEX guardrail_members_item_idx ON guardrail_members (item_id);

COMMENT ON TABLE guardrail_members IS '가드레일에 담은 항목';
COMMENT ON COLUMN guardrail_members.action IS 'block 막기, mask 가리기, log 기록만. 한 항목이 여러 가드레일에 있으면 가장 강한 것을 따른다';

-- 여러 가드레일에 있던 같은 항목은 먼저 만든 것 하나로 합친다
INSERT INTO guardrail_members (guardrail_id, item_id, position, action)
SELECT guardrail_id,
       min(id) OVER (PARTITION BY COALESCE(built_in, ''),
           CASE WHEN built_in IS NULL THEN ROW (name, method, find_values, skip_values, message)::text END),
       position, action
FROM guardrail_items;

-- 기본 제공 항목은 찾는 값이 달랐을 수 있다. 전에 찾던 것을 놓치지 않게
-- 더한 예시는 모두 남기고, 제외할 값은 모든 곳에 있던 것만 남긴다
UPDATE guardrail_items item
SET extra_examples = ARRAY(
        SELECT DISTINCT example FROM guardrail_items old, unnest(old.extra_examples) AS example
        WHERE old.built_in = item.built_in ORDER BY example),
    skip_values = ARRAY(
        SELECT skip FROM unnest(item.skip_values) AS skip
        WHERE NOT EXISTS (
            SELECT 1 FROM guardrail_items old
            WHERE old.built_in = item.built_in AND skip <> ALL (old.skip_values)))
WHERE built_in IN (SELECT built_in FROM guardrail_items GROUP BY built_in HAVING count(*) > 1)
  AND id IN (SELECT item_id FROM guardrail_members);

DELETE FROM guardrail_items WHERE id NOT IN (SELECT item_id FROM guardrail_members);

ALTER TABLE guardrail_items
    DROP COLUMN guardrail_id,
    DROP COLUMN position,
    DROP COLUMN action,
    ADD COLUMN version INT NOT NULL DEFAULT 1,
    ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- 기본 제공 항목은 담지 않았어도 보인다
INSERT INTO guardrail_items (name, built_in, method, message)
SELECT name, built_in, 'shape', name || ' 삭제 후 다시 질문'
FROM (VALUES
    ('주민등록번호', 'rrn'), ('카드번호', 'card'), ('비밀 키', 'key'), ('전화번호', 'phone'),
    ('이메일', 'email'), ('계좌번호', 'account'), ('여권번호', 'passport'), ('운전면허번호', 'license')
) AS ready (name, built_in)
WHERE NOT EXISTS (SELECT 1 FROM guardrail_items old WHERE old.built_in = ready.built_in);

-- 이름은 같은데 찾는 값이 다른 항목은 둘 다 남기고, 나중 것의 이름에 번호를 붙인다
UPDATE guardrail_items item SET name = left(item.name, 10) || ' (' || item.id || ')'
FROM (SELECT id, row_number() OVER (PARTITION BY name ORDER BY built_in NULLS LAST, id) AS nth FROM guardrail_items) AS same
WHERE same.id = item.id AND same.nth > 1;

ALTER TABLE guardrail_items ADD UNIQUE (name), ADD UNIQUE (built_in);

COMMENT ON TABLE guardrail_items IS '검사 항목 전체. 가드레일에 담지 않은 항목은 검사하지 않는다';
COMMENT ON COLUMN guardrail_items.version IS '저장할 때마다 1씩 늘어난다. 두 사람이 동시에 고치면 늦은 쪽을 거절하는 데 쓴다';

ALTER TABLE guardrail_changes ALTER COLUMN guardrail_id DROP NOT NULL;
COMMENT ON COLUMN guardrail_changes.guardrail_id IS '검사 항목에서 바꾼 기록이면 비어 있다';

-- +goose Down
CREATE TEMP TABLE old_items ON COMMIT DROP AS
SELECT m.guardrail_id, m.position, m.action, i.*
FROM guardrail_members m JOIN guardrail_items i ON i.id = m.item_id;
DROP TABLE guardrail_members;
DELETE FROM guardrail_items;
ALTER TABLE guardrail_items
    DROP CONSTRAINT guardrail_items_name_key,
    DROP CONSTRAINT guardrail_items_built_in_key,
    DROP COLUMN version,
    DROP COLUMN updated_at,
    ADD COLUMN guardrail_id BIGINT NOT NULL REFERENCES guardrails (id) ON DELETE CASCADE,
    ADD COLUMN position INT NOT NULL,
    ADD COLUMN action TEXT NOT NULL CHECK (action IN ('block', 'mask', 'log')),
    ADD CHECK (method <> 'ai' OR action <> 'mask'),
    ADD UNIQUE (guardrail_id, name) DEFERRABLE INITIALLY DEFERRED,
    ADD UNIQUE (guardrail_id, built_in) DEFERRABLE INITIALLY DEFERRED;
INSERT INTO guardrail_items
    (guardrail_id, position, name, built_in, method, find_values, extra_examples, skip_values, action, message)
SELECT guardrail_id, position, name, built_in, method, find_values, extra_examples, skip_values, action, message
FROM old_items;
UPDATE guardrails SET version = version + 1;
DELETE FROM guardrail_changes WHERE guardrail_id IS NULL;
ALTER TABLE guardrail_changes ALTER COLUMN guardrail_id SET NOT NULL;
