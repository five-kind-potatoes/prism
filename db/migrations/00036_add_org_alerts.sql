-- +goose Up
-- 조직 전체 예산의 80% 알림. 본부는 직속 예산과 전체 예산이 따로 있어 어느 쪽인지 함께 적는다.
-- 교체 중인 이전 서버는 is_org를 보내지 않으므로 false가 들어간다.
ALTER TABLE budget_alerts
    ADD COLUMN is_org BOOLEAN NOT NULL DEFAULT false,
    DROP CONSTRAINT budget_alerts_pkey,
    ADD PRIMARY KEY (team_id, month, budget_usd, is_org);
COMMENT ON COLUMN budget_alerts.is_org IS 'true면 아래 조직까지 합친 예산(org_budget_usd), false면 팀 예산(monthly_budget_usd)의 알림';

-- +goose Down
DELETE FROM budget_alerts WHERE is_org;
ALTER TABLE budget_alerts
    DROP CONSTRAINT budget_alerts_pkey,
    ADD PRIMARY KEY (team_id, month, budget_usd),
    DROP COLUMN is_org;
