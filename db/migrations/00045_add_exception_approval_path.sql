-- +goose Up
-- 신청 하나에 검사 대상을 여러 개 담고, 날수 대신 시작일과 종료일을 받는다.
-- 결재자와 순서는 신청하는 직원이 정한다.
CREATE TABLE security_exception_items (
    exception_id BIGINT NOT NULL REFERENCES security_exceptions (id) ON DELETE CASCADE,
    item_id      BIGINT REFERENCES guardrail_items (id) ON DELETE SET NULL,
    item         TEXT   NOT NULL,
    UNIQUE (exception_id, item_id)
);
CREATE INDEX ON security_exception_items (item_id);
INSERT INTO security_exception_items SELECT id, item_id, item FROM security_exceptions;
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
INSERT INTO security_exception_steps (exception_id, position, name, kind, status, decided_at)
SELECT id, 1, decided_by, '결재', status, closed_at FROM security_exceptions WHERE status IN ('approved', 'rejected') AND decided_by IS NOT NULL;
COMMENT ON TABLE security_exception_steps IS '신청한 직원이 정한 결재자. position이 작은 사람부터 차례로 처리한다';
COMMENT ON COLUMN security_exception_steps.name IS '신청했을 때의 결재자 이름';
COMMENT ON COLUMN security_exception_steps.kind IS '검토, 결재, 전결 같은 구분. 쓸 수 있는 값은 console-api가 정한다';
COMMENT ON COLUMN security_exception_steps.absence IS '공석인 까닭. 연가, 출장, 교육. 공석이 아니면 비어 있다';
COMMENT ON COLUMN security_exception_steps.status IS '비어 있으면 아직 처리하지 않았거나, 자리에 없어 건너뛰는 사람이다';
-- 결재경로 없이 기다리던 신청은 처리할 사람이 없다. 취소로 바꿔 다시 신청하게 한다
UPDATE security_exceptions SET status = 'canceled', closed_at = now() WHERE status = 'pending';

ALTER TABLE security_exceptions
    ADD COLUMN start_on DATE,
    ADD COLUMN end_on   DATE,
    ADD COLUMN since    DATE;
-- 전에는 승인한 날부터 날수를 셌다
UPDATE security_exceptions SET
    start_on = day, end_on = day + days - 1, since = CASE WHEN status = 'approved' THEN day END
FROM (SELECT id, (CASE WHEN status = 'approved' THEN closed_at ELSE created_at END AT TIME ZONE 'Asia/Seoul')::date AS day
      FROM security_exceptions) AS old
WHERE old.id = security_exceptions.id;
ALTER TABLE security_exceptions
    ALTER COLUMN start_on SET NOT NULL,
    ALTER COLUMN end_on SET NOT NULL,
    ADD CONSTRAINT security_exceptions_period CHECK (end_on - start_on BETWEEN 0 AND 29),
    ADD CONSTRAINT security_exceptions_allowed CHECK ((since IS NULL) = (through IS NULL) AND since <= through),
    DROP COLUMN days,
    DROP COLUMN decided_by,
    DROP COLUMN item_id,  -- 이 칸을 쓰던 색인도 함께 없어진다
    DROP COLUMN item;

COMMENT ON COLUMN security_exceptions.start_on IS '직원이 신청한 시작일';
COMMENT ON COLUMN security_exceptions.end_on IS '직원이 신청한 종료일. 시작일을 넣어 최대 30일';
COMMENT ON COLUMN security_exceptions.since IS '허용하는 첫날(한국 시각). 시작일이 지난 뒤 승인하면 승인한 날이다';

-- +goose Down
-- 대상이 여러 개인 신청은 이름을 하나로 합치고, 대상 번호는 가장 앞의 것만 남긴다.
ALTER TABLE security_exceptions ADD COLUMN days INT, ADD COLUMN item_id BIGINT REFERENCES guardrail_items (id) ON DELETE SET NULL, ADD COLUMN item TEXT, ADD COLUMN decided_by TEXT;
UPDATE security_exceptions e SET
    days = CASE WHEN status = 'approved' THEN through - since ELSE end_on - start_on END + 1,
    item_id = (SELECT min(item_id) FROM security_exception_items WHERE exception_id = e.id),
    -- 마지막으로 처리한 사람
    decided_by = (SELECT name FROM security_exception_steps WHERE exception_id = e.id AND status = e.status ORDER BY position DESC LIMIT 1),
    item = COALESCE((SELECT string_agg(item, ', ' ORDER BY item) FROM security_exception_items WHERE exception_id = e.id), '');
-- 옛 표에서는 같은 대상으로 기다리는 신청이 하나뿐이다
UPDATE security_exceptions e SET status = 'canceled', closed_at = now()
WHERE status = 'pending' AND EXISTS (
    SELECT 1 FROM security_exceptions o
    WHERE o.account_id = e.account_id AND o.item_id = e.item_id AND o.status = 'pending' AND o.id < e.id);
ALTER TABLE security_exceptions
    ALTER COLUMN days SET NOT NULL,
    ALTER COLUMN item SET NOT NULL,
    ADD CONSTRAINT security_exceptions_days_check CHECK (days BETWEEN 1 AND 30),
    DROP COLUMN start_on, DROP COLUMN end_on, DROP COLUMN since;
CREATE UNIQUE INDEX security_exceptions_one_pending ON security_exceptions (account_id, item_id) WHERE status = 'pending';
CREATE INDEX ON security_exceptions (item_id);
DROP TABLE security_exception_items;
DROP TABLE security_exception_steps;
