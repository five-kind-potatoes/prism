-- +goose Up
-- 예산 신청도 신청한 직원이 정한 결재자들이 차례로 처리하고, 모두 끝나면 그 팀의 예산 담당자가 승인한다.
-- 결재는 끝났지만 담당자를 기다리는 신청도 status는 'pending'이다.
-- 그 전에 낸 신청은 결재 단계가 없어 바로 담당자가 처리한다.
ALTER TABLE budget_requests ADD COLUMN title TEXT CHECK (btrim(title) <> '');
COMMENT ON COLUMN budget_requests.title IS '제목을 받기 전에 낸 신청은 비어 있다';
COMMENT ON COLUMN budget_requests.decided_by IS '결재가 끝난 뒤 승인하거나 반려한 예산 담당자 이름. 결재경로에서 반려했으면 비어 있다';

CREATE TABLE budget_request_steps (
    request_id BIGINT      NOT NULL REFERENCES budget_requests (id) ON DELETE CASCADE,
    position   INT         NOT NULL CHECK (position >= 1),
    account_id BIGINT      REFERENCES login_accounts (id) ON DELETE SET NULL,
    name       TEXT        NOT NULL,
    kind       TEXT        NOT NULL,
    absence    TEXT,
    status     TEXT        CHECK (status IN ('approved', 'rejected')),
    decided_at TIMESTAMPTZ,
    PRIMARY KEY (request_id, position),
    UNIQUE (request_id, account_id),
    CHECK ((status IS NULL) = (decided_at IS NULL)),
    CHECK ((kind = '공석') = (absence IS NOT NULL))
);
CREATE INDEX ON budget_request_steps (account_id);
COMMENT ON TABLE budget_request_steps IS '신청한 직원이 정한 결재자. 칸의 뜻은 security_exception_steps와 같다';

-- +goose Down
DROP TABLE budget_request_steps;
COMMENT ON COLUMN budget_requests.decided_by IS '승인하거나 반려한 사람의 이름';
ALTER TABLE budget_requests DROP COLUMN title;
