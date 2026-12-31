-- +goose Up
-- 직원이 자기 한도를 올려 달라고 낸 신청. 팀, 본부, 회사의 예산은 신청할 수 없다.
CREATE TABLE budget_requests (
    id           BIGINT         GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id   BIGINT         NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    team_id      BIGINT         NOT NULL REFERENCES teams (id),
    amount_usd   NUMERIC(14, 6) NOT NULL CHECK (amount_usd > 0),
    reason       TEXT           NOT NULL CHECK (btrim(reason) <> ''),
    status       TEXT           NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'canceled')),
    approved_usd NUMERIC(14, 6) CHECK (approved_usd > 0 AND approved_usd <= amount_usd),
    limit_usd    NUMERIC(14, 6),
    comment      TEXT,
    decided_by   TEXT,
    created_at   TIMESTAMPTZ    NOT NULL DEFAULT now(),
    closed_at    TIMESTAMPTZ,
    CHECK ((status = 'pending') = (closed_at IS NULL)),
    CHECK ((status = 'approved') = (approved_usd IS NOT NULL AND limit_usd IS NOT NULL))
);
-- 한 사람이 기다리는 신청은 하나다
CREATE UNIQUE INDEX budget_requests_one_pending ON budget_requests (account_id) WHERE status = 'pending';
CREATE INDEX ON budget_requests (account_id, id DESC);
CREATE INDEX ON budget_requests (team_id);

COMMENT ON COLUMN budget_requests.team_id IS '신청을 끝냈을 때의 팀. 기다리는 동안에는 신청했을 때의 팀이고, 처리할 사람은 직원의 지금 팀으로 정한다';
COMMENT ON COLUMN budget_requests.amount_usd IS '지금 한도에 더해 달라고 한 금액(달러)';
COMMENT ON COLUMN budget_requests.approved_usd IS '실제로 더해 준 금액. 신청한 금액보다 클 수 없다';
COMMENT ON COLUMN budget_requests.limit_usd IS '승인해서 바뀐 한도';
COMMENT ON COLUMN budget_requests.decided_by IS '승인하거나 반려한 사람의 이름';

-- +goose Down
DROP TABLE budget_requests;
