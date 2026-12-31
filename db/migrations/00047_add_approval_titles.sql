-- +goose Up
-- 전자결재에서 신청할 때 적는 제목. 그 전에 낸 신청과 제목 없이 보낸 예산 신청은 비어 있다.
ALTER TABLE security_exceptions ADD COLUMN title TEXT CHECK (btrim(title) <> '');
ALTER TABLE budget_requests ADD COLUMN title TEXT CHECK (btrim(title) <> '');

-- +goose Down
ALTER TABLE budget_requests DROP COLUMN title;
ALTER TABLE security_exceptions DROP COLUMN title;
