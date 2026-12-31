-- +goose Up
-- 팀마다 위 조직을 적어 본부가 있는 회사도, 팀만 있는 회사도 같은 표를 쓴다.
ALTER TABLE teams
    ADD COLUMN parent_id BIGINT REFERENCES teams (id) CHECK (parent_id <> id),
    -- 자신과 아래 조직이 한 달에 함께 쓸 수 있는 금액. monthly_budget_usd는 이 팀이 직접 내는 비용만 막는다
    ADD COLUMN org_budget_usd NUMERIC(12, 6) CHECK (org_budget_usd >= 0);
COMMENT ON COLUMN teams.parent_id IS '위 조직. 비어 있으면 맨 위 조직이다';
COMMENT ON COLUMN teams.org_budget_usd IS '아래 조직까지 합친 월 예산(달러). 비어 있으면 확인하지 않는다';
CREATE INDEX teams_parent_id ON teams (parent_id);

-- 두 함수는 gateway-api와 console-api가 함께 쓴다. 조직도가 잘못 물려 있어도 끝나게 CYCLE로 멈춘다.
-- 이 조직부터 맨 위 조직까지
-- +goose StatementBegin
CREATE FUNCTION org_line(BIGINT) RETURNS TABLE (id BIGINT, depth INT) LANGUAGE sql STABLE AS $$
    WITH RECURSIVE up (id, parent_id, depth) AS (
        SELECT t.id, t.parent_id, 0 FROM teams t WHERE t.id = $1
        UNION ALL
        SELECT t.id, t.parent_id, up.depth + 1 FROM up JOIN teams t ON t.id = up.parent_id
    ) CYCLE id SET is_loop USING path
    SELECT up.id, up.depth FROM up WHERE NOT up.is_loop
$$;
-- +goose StatementEnd

-- 이 조직과 그 아래 모든 조직
-- +goose StatementBegin
CREATE FUNCTION org_members(BIGINT) RETURNS TABLE (id BIGINT) LANGUAGE sql STABLE AS $$
    WITH RECURSIVE down (id) AS (
        SELECT $1
        UNION ALL
        SELECT t.id FROM down JOIN teams t ON t.parent_id = down.id
    ) CYCLE id SET is_loop USING path
    SELECT down.id FROM down WHERE NOT down.is_loop
$$;
-- +goose StatementEnd

-- +goose Down
DROP FUNCTION org_members(BIGINT);
DROP FUNCTION org_line(BIGINT);
ALTER TABLE teams DROP COLUMN org_budget_usd, DROP COLUMN parent_id;
