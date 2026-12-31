-- +goose Up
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
