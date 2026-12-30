-- 노트북 전용 테스트 데이터. 키가 저장소에 공개되므로 AWS에서는 실행하지 않는다.
-- 여러 번 실행해도 데이터가 중복되지 않는다.
BEGIN;

CREATE TEMP TABLE seed (team TEXT, service TEXT, key TEXT) ON COMMIT DROP;
INSERT INTO seed VALUES
    -- 시연용 회사 "정글컴퍼니"의 서비스. client-app/server/serviceKeys.cjs가 쓴다.
    -- 터미널에서 질문할 때는 범용 AI 채팅의 키를 쓴다
    ('전사 공용', '범용 AI 채팅', 'prism-local-general'),
    ('인사팀', '연차·근태 챗봇', 'prism-local-hr-leave'),
    ('IT·총무팀', 'IT·총무 지원 챗봇', 'prism-local-it-helpdesk'),
    ('법무·보안팀', '보안·법무 챗봇', 'prism-local-sec-policy');

INSERT INTO teams (name) SELECT team FROM seed
ON CONFLICT DO NOTHING;

INSERT INTO services (team_id, name)
SELECT teams.id, seed.service FROM seed JOIN teams ON teams.name = seed.team
ON CONFLICT DO NOTHING;

INSERT INTO api_keys (team_id, service_id, name, key_prefix, key_hash)
SELECT teams.id, services.id, seed.service, 'prism-local', sha256(seed.key::bytea)
FROM seed
JOIN teams ON teams.name = seed.team
JOIN services ON services.team_id = teams.id AND services.name = seed.service
ON CONFLICT DO NOTHING;

COMMIT;
