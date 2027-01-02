-- +goose Up
-- 정책 목록에서 끌어 정한 순서. 보이는 순서일 뿐이고 어느 정책을 먼저 따르는지는 policy_line이 정한다
ALTER TABLE policies ADD COLUMN list_order INTEGER;
COMMENT ON COLUMN policies.list_order IS '목록에서 끌어 정한 순서. 비어 있으면 이름순으로 뒤에 온다';

-- +goose Down
ALTER TABLE policies DROP COLUMN list_order;
