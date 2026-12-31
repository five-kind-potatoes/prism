-- +goose Up
-- 서비스의 한 달 한도. 돈은 팀 예산에서 나가고, 한도는 서비스 하나가 팀 예산을 다 쓰지 않게 막는다.
ALTER TABLE services
    ADD COLUMN monthly_limit_usd NUMERIC(14, 6) CHECK (monthly_limit_usd >= 0);

COMMENT ON COLUMN services.monthly_limit_usd IS '한 달에 쓸 수 있는 최대 금액(달러). 비어 있으면 한도가 없고, 팀 예산만 확인한다';

-- 서비스마다 한 달 동안 쓴 금액과 예약한 금액. 팀의 budget_months와 같은 모양이다.
-- 한도가 없는 서비스도 센다. 그래야 달 중간에 한도를 정해도 이미 쓴 금액이 들어간다
CREATE TABLE service_budget_months (
    service_id BIGINT         NOT NULL REFERENCES services (id),
    month      DATE           NOT NULL,
    spent_usd  NUMERIC(16, 8) NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
    held_usd   NUMERIC(16, 8) NOT NULL DEFAULT 0 CHECK (held_usd >= 0),
    PRIMARY KEY (service_id, month)
);

COMMENT ON COLUMN service_budget_months.month IS '한국 시간으로 그 달의 1일';
COMMENT ON COLUMN service_budget_months.held_usd IS '이 서비스와 달의 budget_holds를 더한 값';

-- 이 요청이 서비스 장부에도 예약했는지. 배포하는 동안 이전 버전 서버가 만든 예약은 팀 장부에만 있어 비어 있다
ALTER TABLE budget_holds
    ADD COLUMN service_id BIGINT,
    ADD FOREIGN KEY (service_id, month) REFERENCES service_budget_months (service_id, month);

-- +goose Down
ALTER TABLE budget_holds DROP COLUMN service_id;
DROP TABLE service_budget_months;
ALTER TABLE services DROP COLUMN monthly_limit_usd;
