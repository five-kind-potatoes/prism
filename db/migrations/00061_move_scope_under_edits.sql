-- +goose Up
-- 이동 범위를 "연동 값으로 고정"이 아니라 "관리자 수정 허용" 아래에 둔다. 고정이면 금액도, 이동도, 위 조직도 바꿀 수 없다.
-- 예산은 범위 끝에 금액을 마음대로 고치는 100(전체 수정)을 더한다.
-- 지금 할 수 있는 일이 그대로 남게 옮긴다
ALTER TABLE company_policy
    DROP CONSTRAINT company_policy_budget_move_check,
    DROP CONSTRAINT company_policy_org_move_check;
UPDATE company_policy SET
    budget_move = CASE WHEN can_edit_budget THEN 100 WHEN budget_move = 0 THEN 1 ELSE budget_move END,
    can_edit_budget = can_edit_budget OR budget_move <> 0,
    org_move = CASE WHEN can_edit_org THEN 99 WHEN org_move = 0 THEN 1 ELSE org_move END,
    can_edit_org = can_edit_org OR org_move <> 0;
ALTER TABLE company_policy
    ALTER COLUMN budget_move SET DEFAULT 1,
    ALTER COLUMN org_move SET DEFAULT 1,
    ADD CONSTRAINT company_policy_budget_move_check CHECK (budget_move BETWEEN 1 AND 100),
    ADD CONSTRAINT company_policy_org_move_check CHECK (org_move BETWEEN 1 AND 99);
COMMENT ON COLUMN company_policy.can_edit_budget IS '관리자가 예산을 budget_move 범위에서 바꿀 수 있는지. 꺼져 있으면 연동한 적 없는 조직도 바꿀 수 없다';
COMMENT ON COLUMN company_policy.can_edit_org IS '관리자가 위 조직을 org_move 범위에서 바꿀 수 있는지. 꺼져 있으면 연동한 적 없는 조직도 바꿀 수 없다';
COMMENT ON COLUMN company_policy.budget_move IS '1~98=위로 그 단계만큼 올라간 조직 안에서 이동(회사까지는 안 감), 99=모든 부서 사이 이동, 100=금액과 합계까지 수정. can_edit_budget이 켜져 있을 때만 뜻이 있다';
COMMENT ON COLUMN company_policy.org_move IS '1~98=위로 그 단계만큼 올라간 조직 안에서 이동, 99=모든 부서와 맨 위. can_edit_org가 켜져 있을 때만 뜻이 있다';

-- +goose Down
ALTER TABLE company_policy
    DROP CONSTRAINT company_policy_budget_move_check,
    DROP CONSTRAINT company_policy_org_move_check;
UPDATE company_policy SET
    budget_move = CASE WHEN can_edit_budget AND budget_move < 100 THEN budget_move ELSE 0 END,
    can_edit_budget = can_edit_budget AND budget_move = 100,
    org_move = CASE WHEN can_edit_org AND org_move < 99 THEN org_move ELSE 0 END,
    can_edit_org = can_edit_org AND org_move = 99;
ALTER TABLE company_policy
    ALTER COLUMN budget_move SET DEFAULT 0,
    ALTER COLUMN org_move SET DEFAULT 0,
    ADD CONSTRAINT company_policy_budget_move_check CHECK (budget_move BETWEEN 0 AND 99),
    ADD CONSTRAINT company_policy_org_move_check CHECK (org_move BETWEEN 0 AND 99);
