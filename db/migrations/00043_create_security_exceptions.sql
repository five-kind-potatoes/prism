-- +goose Up
-- 가드레일이 막거나 가리는 검사 대상을 며칠 동안만 그대로 보내게 해 달라고 직원이 낸 신청.
CREATE TABLE security_exceptions (
    id           BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id   BIGINT      NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    item_id      BIGINT      REFERENCES guardrail_items (id) ON DELETE SET NULL,
    item         TEXT        NOT NULL,
    days         INT         NOT NULL CHECK (days BETWEEN 1 AND 30),
    reason       TEXT        NOT NULL CHECK (btrim(reason) <> ''),
    status       TEXT        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'canceled')),
    through      DATE,
    comment      TEXT,
    decided_by   TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    closed_at    TIMESTAMPTZ,
    stopped_at   TIMESTAMPTZ,
    stopped_by   TEXT,
    CHECK ((status = 'pending') = (closed_at IS NULL)),
    CHECK ((status = 'approved') = (through IS NOT NULL)),
    CHECK (stopped_at IS NULL OR status = 'approved')
);
-- 한 사람이 같은 대상으로 기다리는 신청은 하나다
CREATE UNIQUE INDEX security_exceptions_one_pending ON security_exceptions (account_id, item_id) WHERE status = 'pending';
CREATE INDEX ON security_exceptions (account_id, id DESC);
CREATE INDEX ON security_exceptions (item_id);

COMMENT ON COLUMN security_exceptions.item_id IS '검사 대상. 그 대상을 지우면 비고, 허용도 함께 끝난다';
COMMENT ON COLUMN security_exceptions.item IS '신청했을 때의 검사 대상 이름';
COMMENT ON COLUMN security_exceptions.days IS '신청한 날수. 승인한 날도 하루로 센다';
COMMENT ON COLUMN security_exceptions.through IS '허용하는 마지막 날(한국 시각). 다음 날부터 다시 막거나 가린다';
COMMENT ON COLUMN security_exceptions.stopped_at IS '마지막 날이 되기 전에 관리자가 끝낸 때';

-- +goose Down
DROP TABLE security_exceptions;
