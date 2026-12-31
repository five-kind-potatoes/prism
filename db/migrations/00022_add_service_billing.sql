-- +goose Up
-- 서비스의 비용을 누가 낼지. 전 직원이 쓰는 채팅은 질문한 직원의 팀이 낸다.
ALTER TABLE services
    ADD COLUMN billed_to TEXT NOT NULL DEFAULT 'owner_team' CHECK (billed_to IN ('owner_team', 'user_team'));

COMMENT ON COLUMN services.billed_to IS 'owner_team은 서비스를 운영하는 팀, user_team은 질문한 직원의 팀이 낸다';
COMMENT ON COLUMN request_logs.team_id IS '돈을 낸 팀. 서비스를 운영하는 팀은 api_key_id로 찾는다';

-- +goose Down
COMMENT ON COLUMN request_logs.team_id IS NULL;
ALTER TABLE services DROP COLUMN billed_to;
