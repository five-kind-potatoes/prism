-- 발표용 가상 사용 기록. 최근 30일 동안 보안·법무 챗봇이 비용 대부분을 쓴 것처럼 보이게 한다.
-- 노트북에서만 쓴다. dev-seed.sql을 먼저 실행해야 한다.
-- 다시 실행하면 전에 넣은 가상 기록만 지우고 오늘 날짜에 맞춰 새로 넣는다. 실제 기록은 건드리지 않는다.
--
-- 넣기:   docker compose exec -T db psql -U prism -d prism < db/demo-stats.sql
-- 지우기: docker compose exec -T db psql -U prism -d prism -v only_delete=1 < db/demo-stats.sql
\set ON_ERROR_STOP on
BEGIN;

-- 실행하는 동안 예산 장부가 바뀌지 않게 한다
LOCK TABLE service_budget_months, budget_months, request_logs IN SHARE ROW EXCLUSIVE MODE;

-- 가상 기록은 id가 모두 00000000de30으로 끝난다
DELETE FROM request_logs WHERE id::text LIKE '%-00000000de30';

\if :{?only_delete}
\else

DO $$
BEGIN
    IF (SELECT count(*) FROM api_keys WHERE key_prefix = 'prism-local') < 4 THEN
        RAISE EXCEPTION 'db/dev-seed.sql을 먼저 실행해 주세요';
    END IF;
END $$;

SELECT setseed(0.42);

-- 직원마다 어느 서비스를 얼마나, 어떻게 썼는지. smart는 고성능 모델로 간 비율이다
CREATE TEMP TABLE plan (service TEXT, user_id TEXT, requests INT, smart NUMERIC, input INT, output INT, is_auto BOOLEAN) ON COMMIT DROP;
INSERT INTO plan VALUES
    -- 업무에 쓰는 채팅. 부서와 관계없이 모든 직원이 쓴다
    ('범용 AI 채팅',     'emp-014', 280, 0.35,  900,  700, true),
    ('범용 AI 채팅',     'emp-022', 230, 0.30,  900,  700, true),
    ('범용 AI 채팅',     'emp-027', 240, 0.30,  800,  700, true),
    ('범용 AI 채팅',     'emp-031', 140, 0.25,  700,  600, true),
    ('범용 AI 채팅',     'emp-041',  80, 0.15,  400,  400, true),
    ('연차·근태 챗봇',   'emp-014',  60, 0.03,  600,  150, true),
    ('연차·근태 챗봇',   'emp-022',  50, 0.03,  600,  150, true),
    ('연차·근태 챗봇',   'emp-031',  70, 0.03,  600,  150, true),
    ('연차·근태 챗봇',   'emp-041',  90, 0.03,  600,  150, true),
    ('IT·총무 지원 챗봇', 'emp-035',  70, 0.05,  500,  200, true),
    ('IT·총무 지원 챗봇', 'emp-038',  80, 0.05,  500,  200, true),
    ('IT·총무 지원 챗봇', 'emp-041', 100, 0.05,  500,  200, true),
    -- 긴 계약서를 넣고 고성능 모델만 골라 검토해 비용 대부분을 쓴 챗봇
    ('보안·법무 챗봇',   'emp-052', 360, 0.95, 7000, 1500, false),
    ('보안·법무 챗봇',   'emp-027', 210, 0.95, 6500, 1400, false),
    ('보안·법무 챗봇',   'emp-038', 180, 0.95, 6500, 1400, false),
    ('보안·법무 챗봇',   'emp-041', 110, 0.40,  700,  500, true);

CREATE TEMP TABLE demo ON COMMIT DROP AS
WITH picked AS MATERIALIZED (
    SELECT p.*,
           -- 최근일수록 조금 더 많이 쓴다. 한국 시간 9시부터 19시 사이다
           (now() AT TIME ZONE 'Asia/Seoul')::date - floor(power(random(), 1.3) * 30)::int AS day,
           make_interval(secs => 9 * 3600 + random() * 10 * 3600) AS clock,
           random() < p.smart AS is_smart,
           random() AS weekend, random() AS event, random() AS private,
           0.5 + random() AS input_rate, 0.5 + random() AS output_rate, random() AS speed
    FROM plan p, generate_series(1, p.requests)
), timed AS (
    SELECT *, (day + clock) AT TIME ZONE 'Asia/Seoul' AS created_at,
           CASE
               WHEN event < 0.010 THEN 'personal_info_blocked'
               WHEN event < 0.014 THEN 'provider_timeout'
               -- 한 공급사가 실패해 대체 모델이 답한 요청. 아래에서 모델을 바꾼다
               WHEN event < 0.030 THEN 'fallback'
           END AS what
    FROM picked
    WHERE extract(isodow FROM day) < 6 OR weekend < 0.1 -- 주말에는 거의 쓰지 않는다
)
SELECT (left(gen_random_uuid()::text, 24) || '00000000de30')::uuid AS id,
       k.team_id, k.id AS api_key_id, t.user_id, t.is_auto, t.what, t.private, t.speed, t.created_at,
       CASE WHEN t.is_smart THEN 'prism-smart' ELSE 'prism-fast' END AS alias,
       CASE WHEN t.is_smart THEN 'claude-opus-5-6'
            WHEN t.what = 'fallback' THEN 'claude-haiku-5-5'
            ELSE 'gpt-6-luna' END AS model,
       (t.input * t.input_rate)::int AS input_tokens,
       (t.output * t.output_rate)::int AS output_tokens
FROM timed t
JOIN api_keys k ON k.name = t.service AND k.key_prefix = 'prism-local'
WHERE t.created_at < now() - interval '10 minutes'; -- 시연하며 보내는 요청이 목록의 맨 위에 오게 한다

INSERT INTO request_logs (id, team_id, api_key_id, user_id, model_alias, provider, provider_model, is_streaming,
    status_code, error_code, input_tokens, output_tokens, cost_usd, budget_usd, attempts, personal_info,
    first_token_ms, latency_ms, created_at)
-- 모델을 부르기 전에 막은 요청
SELECT id, team_id, api_key_id, user_id, alias, NULL, NULL, true,
       400, what, NULL::int, NULL::int, NULL::numeric, NULL::numeric, 0, '{"주민등록번호": 1}'::jsonb,
       NULL::int, 5 + (speed * 10)::int, created_at
FROM demo WHERE what = 'personal_info_blocked'
UNION ALL
-- 답변을 받지 못한 요청
SELECT d.id, team_id, api_key_id, user_id, alias, m.provider, m.name, true,
       504, what, NULL, NULL, NULL, 0, 1, NULL,
       NULL, 30000 + (speed * 500)::int, d.created_at
FROM demo d JOIN models m ON m.name = d.model WHERE what = 'provider_timeout'
UNION ALL
-- 답변한 요청. 비용은 모델 표의 요금(토큰 100만 개당 달러)으로 계산한다
SELECT d.id, team_id, api_key_id, user_id, alias, m.provider, m.name, true,
       200, NULL, input_tokens, output_tokens, c.usd, c.usd,
       CASE WHEN what = 'fallback' AND alias = 'prism-fast' THEN 3 ELSE 1 END,
       CASE WHEN private < 0.05 THEN '{"전화번호": 1}'::jsonb WHEN private < 0.08 THEN '{"이메일": 1}'::jsonb END,
       700 + (speed * 900)::int, 900 + (speed * 900)::int + output_tokens * 5, d.created_at
FROM demo d
JOIN models m ON m.name = d.model
CROSS JOIN LATERAL (SELECT round((input_tokens * m.input_price + output_tokens * m.output_price) / 1000000, 8) AS usd) c
WHERE what IS NULL OR what = 'fallback';

-- 라우터가 고른 이유. DB 변경 14번이 적용된 뒤에만 있는 열이다
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'request_logs' AND column_name = 'requested_alias') THEN
        EXECUTE $sql$
            UPDATE request_logs r SET requested_alias = 'prism-auto', route_reason = 'embedding_router'
            FROM demo d WHERE d.id = r.id AND d.is_auto
        $sql$;
    ELSE
        RAISE NOTICE 'DB가 최신이 아니라 자동 선택 표시는 넣지 않았습니다. docker compose up -d --build 뒤에 다시 실행해 주세요';
    END IF;
END $$;

\endif

-- 예산 장부의 쓴 금액을 요청 기록의 합과 맞춘다. 진행 중인 예약(held_usd)은 그대로 둔다
INSERT INTO budget_months (team_id, month, spent_usd)
SELECT team_id, date_trunc('month', created_at AT TIME ZONE 'Asia/Seoul')::date, COALESCE(sum(budget_usd), 0)
FROM request_logs GROUP BY 1, 2
ON CONFLICT (team_id, month) DO UPDATE SET spent_usd = EXCLUDED.spent_usd;
UPDATE budget_months b SET spent_usd = 0
WHERE NOT EXISTS (
    SELECT 1 FROM request_logs r
    WHERE r.team_id = b.team_id AND date_trunc('month', r.created_at AT TIME ZONE 'Asia/Seoul')::date = b.month
);

-- 서비스의 장부도 같은 방법으로 맞춘다
INSERT INTO service_budget_months (service_id, month, spent_usd)
SELECT k.service_id, date_trunc('month', r.created_at AT TIME ZONE 'Asia/Seoul')::date, COALESCE(sum(r.budget_usd), 0)
FROM request_logs r JOIN api_keys k ON k.id = r.api_key_id WHERE k.service_id IS NOT NULL GROUP BY 1, 2
ON CONFLICT (service_id, month) DO UPDATE SET spent_usd = EXCLUDED.spent_usd;
UPDATE service_budget_months b SET spent_usd = 0
WHERE NOT EXISTS (
    SELECT 1 FROM request_logs r JOIN api_keys k ON k.id = r.api_key_id
    WHERE k.service_id = b.service_id AND date_trunc('month', r.created_at AT TIME ZONE 'Asia/Seoul')::date = b.month
);

COMMIT;

SELECT t.name AS "팀", r.user_id AS "직원", count(*) AS "요청", round(sum(r.cost_usd), 2) AS "비용($)"
FROM request_logs r JOIN teams t ON t.id = r.team_id
WHERE r.id::text LIKE '%-00000000de30'
GROUP BY 1, 2 ORDER BY 4 DESC NULLS LAST;
