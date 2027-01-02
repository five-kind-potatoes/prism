-- +goose Up
-- 정책 하나가 가드레일과 사용 모델을 묶는다. 예산은 teams에 있는 값을 그대로 쓰므로 여기에는 없다.
CREATE TABLE policies (
    id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name       TEXT        NOT NULL UNIQUE CHECK (char_length(name) BETWEEN 1 AND 20),
    team_id    BIGINT      REFERENCES teams (id),
    is_base    BOOLEAN     NOT NULL DEFAULT false,
    is_on      BOOLEAN     NOT NULL DEFAULT false,
    is_first   BOOLEAN     NOT NULL DEFAULT false,
    guard_mode TEXT        NOT NULL DEFAULT 'follow' CHECK (guard_mode IN ('follow', 'all', 'chosen')),
    alias_mode TEXT        NOT NULL DEFAULT 'follow' CHECK (alias_mode IN ('follow', 'all', 'chosen')),
    version    INTEGER     NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT policies_first_is_for_all CHECK (NOT is_first OR team_id IS NULL),
    -- 기본 정책은 마지막에 확인하므로 언제나 켜져 있고, 모든 설정을 정해 둔다
    CONSTRAINT policies_base_is_complete CHECK (
        NOT is_base OR (team_id IS NULL AND is_on AND NOT is_first AND guard_mode <> 'follow' AND alias_mode <> 'follow'))
);

COMMENT ON COLUMN policies.team_id IS '적용할 팀. 비어 있으면 전 직원이다. 아래 조직에도 적용한다';
COMMENT ON COLUMN policies.is_first IS '우선 적용. 팀 정책보다 먼저 따르는 전 직원 정책';
COMMENT ON COLUMN policies.guard_mode IS 'follow=다음 정책을 따름, all=모든 가드레일, chosen=policy_guardrails에 고른 것만';
COMMENT ON COLUMN policies.alias_mode IS 'follow=다음 정책을 따름, all=모든 모델, chosen=policy_aliases에 고른 것만';

-- 한 대상에 켜진 정책은 하나다
CREATE UNIQUE INDEX policies_one_on_idx ON policies (COALESCE(team_id, 0)) WHERE is_on AND NOT is_base;
CREATE UNIQUE INDEX policies_one_base_idx ON policies (is_base) WHERE is_base;

CREATE TABLE policy_guardrails (
    policy_id    BIGINT NOT NULL REFERENCES policies (id) ON DELETE CASCADE,
    guardrail_id BIGINT NOT NULL REFERENCES guardrails (id),
    PRIMARY KEY (policy_id, guardrail_id)
);
CREATE INDEX policy_guardrails_guardrail_idx ON policy_guardrails (guardrail_id);

CREATE TABLE policy_aliases (
    policy_id BIGINT NOT NULL REFERENCES policies (id) ON DELETE CASCADE,
    alias     TEXT   NOT NULL REFERENCES model_aliases (alias),
    PRIMARY KEY (policy_id, alias)
);
CREATE INDEX policy_aliases_alias_idx ON policy_aliases (alias);

-- 고치거나 지우지 않는 기록. 정책을 지워도 남도록 이름을 함께 적는다
CREATE TABLE policy_changes (
    id          BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    policy_id   BIGINT      NOT NULL,
    policy      TEXT        NOT NULL,
    summary     TEXT        NOT NULL,
    reason      TEXT,
    employee_no TEXT,
    name        TEXT        NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON COLUMN policy_changes.name IS '바꾼 사람';

-- 지금까지처럼 모든 가드레일과 모든 모델로 시작한다
INSERT INTO policies (name, is_base, is_on, guard_mode, alias_mode) VALUES ('기본 정책', true, true, 'all', 'all');

-- 이 팀이 따르는 정책을 먼저 확인할 순서대로 돌려준다.
-- 우선 적용 전 직원 정책, 이 팀과 가까운 위 조직의 정책, 나머지 전 직원 정책, 기본 정책 순이다.
-- 설정마다 follow가 아닌 첫 정책의 값을 쓴다. 게이트웨이와 콘솔이 함께 쓴다
-- +goose StatementBegin
CREATE FUNCTION policy_line(BIGINT) RETURNS TABLE (id BIGINT, place BIGINT) LANGUAGE sql STABLE AS $$
    SELECT p.id, row_number() OVER (ORDER BY
        CASE WHEN p.is_base THEN 3 WHEN p.is_first THEN 0 WHEN p.team_id IS NOT NULL THEN 1 ELSE 2 END, o.depth, p.id)
    FROM policies p LEFT JOIN org_line($1) o ON o.id = p.team_id
    WHERE p.is_on AND (p.team_id IS NULL OR o.id IS NOT NULL)
$$;
-- +goose StatementEnd

-- +goose Down
DROP FUNCTION policy_line(BIGINT);
DROP TABLE policy_changes;
DROP TABLE policy_aliases;
DROP TABLE policy_guardrails;
DROP TABLE policies;
