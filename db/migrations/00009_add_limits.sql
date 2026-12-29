-- +goose Up
-- 팀과 키의 한도. 기본값은 docs/steps/04-운영-안정성.md에서 정했고, 이미 있는 팀과 키에도 적용된다.
ALTER TABLE teams
    ADD COLUMN monthly_budget_usd  NUMERIC(14, 6) NOT NULL DEFAULT 50 CHECK (monthly_budget_usd >= 0),
    ADD COLUMN on_limit            TEXT           NOT NULL DEFAULT 'block' CHECK (on_limit IN ('block', 'downgrade', 'notify')),
    ADD COLUMN low_cost_alias      TEXT REFERENCES model_aliases (alias),
    ADD COLUMN requests_per_minute INTEGER        NOT NULL DEFAULT 300 CHECK (requests_per_minute > 0),
    ADD COLUMN tokens_per_minute   INTEGER        NOT NULL DEFAULT 1000000 CHECK (tokens_per_minute > 0),
    ADD CONSTRAINT teams_downgrade_needs_alias CHECK (on_limit <> 'downgrade' OR low_cost_alias IS NOT NULL);

COMMENT ON COLUMN teams.monthly_budget_usd IS '한 달 예산(달러). 매달 1일 0시(한국 시간)에 새로 시작한다';
COMMENT ON COLUMN teams.on_limit IS '예산을 넘을 때: block=차단, downgrade=low_cost_alias로 전환, notify=알림만';

ALTER TABLE api_keys
    ADD COLUMN requests_per_minute INTEGER NOT NULL DEFAULT 100 CHECK (requests_per_minute > 0),
    ADD COLUMN tokens_per_minute   INTEGER NOT NULL DEFAULT 300000 CHECK (tokens_per_minute > 0);

ALTER TABLE request_logs
    ADD COLUMN budget_usd NUMERIC(14, 8) CHECK (budget_usd >= 0),
    ADD COLUMN attempts   INTEGER        CHECK (attempts >= 0);

COMMENT ON COLUMN request_logs.budget_usd IS '예산에서 뺀 금액. 실제 비용을 모르면 최대 비용이므로 cost_usd보다 클 수 있다';
COMMENT ON COLUMN request_logs.attempts IS 'LLM을 호출한 횟수. 재시도와 대체 API 호출을 포함한다';

-- 이미 있는 기록도 이번 달 예산에 넣는다
UPDATE request_logs SET budget_usd = cost_usd WHERE cost_usd IS NOT NULL;

-- 예산의 80%를 넘었다는 알림. 예산을 바꾸면 새 예산으로 다시 알린다
CREATE TABLE budget_alerts (
    team_id    BIGINT         NOT NULL REFERENCES teams (id),
    month      DATE           NOT NULL,
    budget_usd NUMERIC(14, 6) NOT NULL,
    used_usd   NUMERIC(14, 8) NOT NULL,
    created_at TIMESTAMPTZ    NOT NULL DEFAULT now(),
    PRIMARY KEY (team_id, month, budget_usd)
);

-- +goose Down
DROP TABLE budget_alerts;
ALTER TABLE request_logs
    DROP COLUMN budget_usd,
    DROP COLUMN attempts;
ALTER TABLE api_keys
    DROP COLUMN requests_per_minute,
    DROP COLUMN tokens_per_minute;
ALTER TABLE teams
    DROP CONSTRAINT teams_downgrade_needs_alias,
    DROP COLUMN monthly_budget_usd,
    DROP COLUMN on_limit,
    DROP COLUMN low_cost_alias,
    DROP COLUMN requests_per_minute,
    DROP COLUMN tokens_per_minute;
