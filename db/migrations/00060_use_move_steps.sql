-- +goose Up
-- 이동 범위를 "바로 위 조직", "본부" 대신 위로 몇 단계까지인지로 정한다.
-- "본부"는 지금 조직도에서 뜻이 같은 단계로 바꾼다. 조직도가 나중에 깊어져도 범위가 저절로 넓어지지 않는다
ALTER TABLE company_policy
    DROP CONSTRAINT company_policy_budget_move_check,
    DROP CONSTRAINT company_policy_org_move_check,
    ALTER COLUMN budget_move DROP DEFAULT,
    ALTER COLUMN org_move DROP DEFAULT;

-- 회사(아래 조직이 있는 하나뿐인 맨 위 조직)는 단계에서 뺀다
CREATE TEMP TABLE move_steps ON COMMIT DROP AS
WITH RECURSIVE tree AS (
    SELECT id, 0 AS depth FROM teams WHERE parent_id IS NULL
    UNION ALL
    SELECT t.id, tree.depth + 1 FROM teams t JOIN tree ON t.parent_id = tree.id
), tops AS (
    SELECT count(*) AS count FROM teams t
    WHERE parent_id IS NULL AND EXISTS (SELECT 1 FROM teams c WHERE c.parent_id = t.id)
)
SELECT LEAST(98, GREATEST(1, COALESCE(max(depth), 0)
       - CASE WHEN (SELECT count FROM tops) = 1 THEN 1 ELSE 0 END)) AS division
FROM tree;

ALTER TABLE company_policy
    ALTER COLUMN budget_move TYPE TEXT
        USING CASE budget_move WHEN 'none' THEN '0' WHEN 'parent' THEN '1' WHEN 'company' THEN '99' ELSE budget_move END,
    ALTER COLUMN org_move TYPE TEXT
        USING CASE org_move WHEN 'none' THEN '0' WHEN 'parent' THEN '1' WHEN 'company' THEN '99' ELSE org_move END;
UPDATE company_policy SET budget_move = (SELECT division FROM move_steps) WHERE budget_move = 'division';
UPDATE company_policy SET org_move = (SELECT division FROM move_steps) WHERE org_move = 'division';
ALTER TABLE company_policy
    ALTER COLUMN budget_move TYPE SMALLINT USING budget_move::smallint,
    ALTER COLUMN org_move TYPE SMALLINT USING org_move::smallint,
    ALTER COLUMN budget_move SET DEFAULT 0,
    ALTER COLUMN org_move SET DEFAULT 0,
    ADD CONSTRAINT company_policy_budget_move_check CHECK (budget_move BETWEEN 0 AND 99),
    ADD CONSTRAINT company_policy_org_move_check CHECK (org_move BETWEEN 0 AND 99);
COMMENT ON COLUMN company_policy.budget_move IS '0=이동 안 함, 1~98=위로 그 단계만큼 올라간 조직 안(회사까지는 안 감), 99=회사 전체. can_edit_budget이 꺼져 있을 때만 뜻이 있다';
COMMENT ON COLUMN company_policy.org_move IS '위 조직을 어디까지 바꿀 수 있는지. 값의 뜻은 budget_move와 같다. can_edit_org가 꺼져 있을 때만 뜻이 있다';

-- +goose Down
-- 2단계 이상은 넓어지지 않게 바로 위 조직으로 돌린다
ALTER TABLE company_policy
    DROP CONSTRAINT company_policy_budget_move_check,
    DROP CONSTRAINT company_policy_org_move_check,
    ALTER COLUMN budget_move DROP DEFAULT,
    ALTER COLUMN org_move DROP DEFAULT,
    ALTER COLUMN budget_move TYPE TEXT
        USING CASE budget_move WHEN 0 THEN 'none' WHEN 99 THEN 'company' ELSE 'parent' END,
    ALTER COLUMN org_move TYPE TEXT
        USING CASE org_move WHEN 0 THEN 'none' WHEN 99 THEN 'company' ELSE 'parent' END;
ALTER TABLE company_policy
    ALTER COLUMN budget_move SET DEFAULT 'none',
    ALTER COLUMN org_move SET DEFAULT 'none',
    ADD CONSTRAINT company_policy_budget_move_check CHECK (budget_move IN ('none', 'parent', 'division', 'company')),
    ADD CONSTRAINT company_policy_org_move_check CHECK (org_move IN ('none', 'parent', 'division', 'company'));
