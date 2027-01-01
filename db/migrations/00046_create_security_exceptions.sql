-- +goose Up
-- 가드레일이 막거나 가리는 검사 대상을 며칠 동안만 그대로 보내게 해 달라고 직원이 낸 신청.
-- 신청한 직원이 정한 결재자들이 차례로 처리하고, 모두 끝나면 보안 관리자가 승인해야 허용된다.
-- 결재는 끝났지만 보안 관리자를 기다리는 신청도 status는 'pending'이다.
CREATE TABLE security_exceptions (
    id         BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id BIGINT      NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    title      TEXT        CHECK (btrim(title) <> ''),
    reason     TEXT        NOT NULL CHECK (btrim(reason) <> ''),
    start_on   DATE        NOT NULL,
    end_on     DATE        NOT NULL,
    status     TEXT        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'canceled')),
    since      DATE,
    through    DATE,
    decided_by TEXT,
    comment    TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    closed_at  TIMESTAMPTZ,
    stopped_at TIMESTAMPTZ,
    stopped_by TEXT,
    CHECK (end_on - start_on BETWEEN 0 AND 29),
    CHECK ((since IS NULL) = (through IS NULL) AND since <= through),
    CHECK ((status = 'pending') = (closed_at IS NULL)),
    CHECK ((status = 'approved') = (through IS NOT NULL)),
    CHECK (stopped_at IS NULL OR status = 'approved')
);
CREATE INDEX ON security_exceptions (account_id, id DESC);
COMMENT ON COLUMN security_exceptions.start_on IS '직원이 신청한 시작일';
COMMENT ON COLUMN security_exceptions.end_on IS '직원이 신청한 종료일. 시작일을 넣어 최대 30일';
COMMENT ON COLUMN security_exceptions.since IS '허용하는 첫날(한국 시각). 시작일이 지난 뒤 승인하면 승인한 날이다';
COMMENT ON COLUMN security_exceptions.through IS '허용하는 마지막 날(한국 시각). 다음 날부터 다시 막거나 가린다';
COMMENT ON COLUMN security_exceptions.decided_by IS '결재가 끝난 뒤 승인하거나 반려한 보안 관리자 이름. 결재경로에서 반려했으면 비어 있다';
COMMENT ON COLUMN security_exceptions.stopped_at IS '마지막 날이 되기 전에 관리자가 끝낸 때';

CREATE TABLE security_exception_items (
    exception_id BIGINT NOT NULL REFERENCES security_exceptions (id) ON DELETE CASCADE,
    item_id      BIGINT REFERENCES guardrail_items (id) ON DELETE SET NULL,
    item         TEXT   NOT NULL,
    UNIQUE (exception_id, item_id)
);
CREATE INDEX ON security_exception_items (item_id);
COMMENT ON COLUMN security_exception_items.item_id IS '검사 대상. 그 대상을 지우면 비고, 그 대상의 허용도 함께 끝난다';
COMMENT ON COLUMN security_exception_items.item IS '신청했을 때의 검사 대상 이름';

CREATE TABLE security_exception_steps (
    exception_id BIGINT      NOT NULL REFERENCES security_exceptions (id) ON DELETE CASCADE,
    position     INT         NOT NULL CHECK (position >= 1),
    account_id   BIGINT      REFERENCES login_accounts (id) ON DELETE SET NULL,
    name         TEXT        NOT NULL,
    kind         TEXT        NOT NULL,
    absence      TEXT,
    status       TEXT        CHECK (status IN ('approved', 'rejected')),
    decided_at   TIMESTAMPTZ,
    PRIMARY KEY (exception_id, position),
    UNIQUE (exception_id, account_id),
    CHECK ((status IS NULL) = (decided_at IS NULL)),
    CHECK ((kind = '공석') = (absence IS NOT NULL))
);
CREATE INDEX ON security_exception_steps (account_id);
COMMENT ON TABLE security_exception_steps IS '신청한 직원이 정한 결재자. position이 작은 사람부터 차례로 처리한다';
COMMENT ON COLUMN security_exception_steps.name IS '신청했을 때의 결재자 이름';
COMMENT ON COLUMN security_exception_steps.kind IS '검토, 결재, 전결 같은 구분. 쓸 수 있는 값은 console-api가 정한다';
COMMENT ON COLUMN security_exception_steps.absence IS '공석인 까닭. 연가, 출장, 교육. 공석이 아니면 비어 있다';
COMMENT ON COLUMN security_exception_steps.status IS '비어 있으면 아직 처리하지 않았거나, 자리에 없어 건너뛰는 사람이다';

-- 직원이 자주 쓰는 결재경로를 이름을 붙여 저장한 것(보고경로그룹). 본인만 보고 쓴다.
CREATE TABLE approval_groups (
    id         BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id BIGINT      NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    name       TEXT        NOT NULL CHECK (btrim(name) <> ''),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (account_id, name)
);
CREATE TABLE approval_group_steps (
    group_id   BIGINT NOT NULL REFERENCES approval_groups (id) ON DELETE CASCADE,
    position   INT    NOT NULL CHECK (position >= 1),
    account_id BIGINT NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    kind       TEXT   NOT NULL,
    absence    TEXT,
    PRIMARY KEY (group_id, position),
    UNIQUE (group_id, account_id),
    CHECK ((kind = '공석') = (absence IS NOT NULL))
);
CREATE INDEX ON approval_group_steps (account_id);
COMMENT ON COLUMN approval_group_steps.kind IS '구분. security_exception_steps.kind와 같다';

-- +goose Down
DROP TABLE approval_group_steps;
DROP TABLE approval_groups;
DROP TABLE security_exception_steps;
DROP TABLE security_exception_items;
DROP TABLE security_exceptions;
