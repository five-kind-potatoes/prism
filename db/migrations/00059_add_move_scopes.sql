-- +goose Up
-- 예산과 조직을 연동 값으로 고정했을 때, 조직도의 어느 범위 안에서 옮길 수 있는지
ALTER TABLE company_policy
    ADD COLUMN budget_move TEXT NOT NULL DEFAULT 'none'
        CHECK (budget_move IN ('none', 'parent', 'division', 'company')),
    ADD COLUMN org_move TEXT NOT NULL DEFAULT 'none'
        CHECK (org_move IN ('none', 'parent', 'division', 'company'));
COMMENT ON COLUMN company_policy.budget_move IS 'none=이동 안 함, parent=바로 위 조직의 합계 고정, division=본부(회사 바로 아래 조직)의 합계 고정, company=회사 합계만 고정. can_edit_budget이 꺼져 있을 때만 뜻이 있다';
COMMENT ON COLUMN company_policy.org_move IS '위 조직을 어디까지 바꿀 수 있는지. 값의 뜻은 budget_move와 같다. can_edit_org가 꺼져 있을 때만 뜻이 있다';
COMMENT ON COLUMN company_policy.can_edit_budget IS '예산 금액을 관리자가 고칠 수 있는지. 꺼져 있으면 연동한 적 없는 조직도 고칠 수 없다';
COMMENT ON COLUMN company_policy.can_edit_org IS '위 조직을 관리자가 마음대로 고칠 수 있는지. 꺼져 있으면 연동한 적 없는 조직도 org_move를 따른다';

-- +goose Down
ALTER TABLE company_policy DROP COLUMN budget_move, DROP COLUMN org_move;
