-- +goose Up
-- 팀마다 한 달 동안 쓴 금액(spent)과 답변 중인 요청이 예약한 금액(held).
-- 확인과 예약을 UPDATE 한 번으로 하므로, 동시에 와도 예산을 넘지 않는다.
CREATE TABLE budget_months (
    team_id   BIGINT         NOT NULL REFERENCES teams (id),
    month     DATE           NOT NULL,
    spent_usd NUMERIC(16, 8) NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
    held_usd  NUMERIC(16, 8) NOT NULL DEFAULT 0 CHECK (held_usd >= 0),
    PRIMARY KEY (team_id, month)
);

COMMENT ON COLUMN budget_months.month IS '한국 시간으로 그 달의 1일';
COMMENT ON COLUMN budget_months.held_usd IS '이 팀과 달의 budget_holds를 더한 값';

-- 답변 중인 요청의 예약. 요청이 끝나면 지우고 request_logs에 기록한다.
-- 서버가 꺼져 남은 줄은 최대 비용을 쓴 요청으로 기록하고 지운다. 그때 쓸 항목을 함께 담는다.
CREATE TABLE budget_holds (
    id             UUID PRIMARY KEY,
    team_id        BIGINT         NOT NULL,
    month          DATE           NOT NULL,
    amount_usd     NUMERIC(16, 8) NOT NULL CHECK (amount_usd >= 0),
    api_key_id     BIGINT         NOT NULL REFERENCES api_keys (id),
    model_alias    TEXT           NOT NULL,
    is_streaming   BOOLEAN        NOT NULL,
    task_name      TEXT,
    prompt_version TEXT,
    user_id        TEXT,
    created_at     TIMESTAMPTZ    NOT NULL DEFAULT now(),
    FOREIGN KEY (team_id, month) REFERENCES budget_months (team_id, month)
);

COMMENT ON COLUMN budget_holds.id IS '요청 ID. 끝나면 request_logs.id가 된다';

-- +goose Down
DROP TABLE budget_holds;
DROP TABLE budget_months;
