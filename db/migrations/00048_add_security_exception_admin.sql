-- +goose Up
-- 결재경로가 모두 끝나면 보안 관리자가 승인해야 허용된다.
-- 결재는 끝났지만 관리자를 기다리는 신청도 status는 'pending'이다.
ALTER TABLE security_exceptions ADD COLUMN decided_by TEXT;
COMMENT ON COLUMN security_exceptions.decided_by IS '결재가 끝난 뒤 승인하거나 반려한 보안 관리자 이름. 결재경로에서 반려했거나 관리자 승인이 생기기 전에 허용된 신청은 비어 있다';

-- +goose Down
ALTER TABLE security_exceptions DROP COLUMN decided_by;
