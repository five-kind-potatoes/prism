-- 노트북 전용 테스트 데이터. 키가 저장소에 공개되므로 AWS에서는 실행하지 않는다.
-- 테스트용 Prism 키: prism-local-only-key
-- 여러 번 실행해도 데이터가 중복되지 않는다.
BEGIN;

INSERT INTO teams (name) VALUES ('local-team')
ON CONFLICT DO NOTHING;

INSERT INTO api_keys (team_id, name, key_prefix, key_hash)
SELECT id, 'local-service', 'prism-local', sha256('prism-local-only-key'::bytea)
FROM teams
WHERE name = 'local-team'
ON CONFLICT DO NOTHING;

COMMIT;
