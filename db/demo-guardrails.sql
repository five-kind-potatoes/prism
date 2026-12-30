-- 발표용 가드레일 항목. "회사 기밀"에 금지어, 고객번호, 계약번호, 사내 프로젝트명을 넣는다.
-- 노트북에서만 쓴다. 같은 이름의 항목이 이미 있으면 그대로 두므로 다시 실행해도 된다.
--
-- 넣기: docker compose exec -T db psql -U prism -d prism < db/demo-guardrails.sql
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO guardrail_items
    (guardrail_id, position, name, method, find_values, skip_values, action, message)
SELECT guardrails.id, 10 + position, item, method, find_values, skip_values, action, message
FROM (VALUES
    (1, '금지어', 'word', ARRAY['한빛상사', '인수합병', '구조조정'], ARRAY['한빛상사 홈페이지'], 'block', '금지어 삭제 후 다시 질문'),
    (2, '고객번호', 'shape', ARRAY['CU-123456'], ARRAY['CU-000000'], 'mask', ''),
    (3, '계약번호', 'regex', ARRAY['CT[0-9]{4}-[0-9]{4}'], ARRAY[]::text[], 'mask', ''),
    (4, '사내 프로젝트명', 'ai', ARRAY['출시 전 제품이나 프로젝트를 묻는 질문'], ARRAY[]::text[], 'log', '')
) AS demo (position, item, method, find_values, skip_values, action, message)
JOIN guardrails ON guardrails.name = '회사 기밀'
WHERE NOT EXISTS (
    SELECT 1 FROM guardrail_items old WHERE old.guardrail_id = guardrails.id AND old.name = item
);

-- 게이트웨이가 바뀐 것을 알게 한다
UPDATE guardrails SET version = version + 1, updated_at = now() WHERE name = '회사 기밀';

COMMIT;
