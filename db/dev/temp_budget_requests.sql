-- 임시 파일. 예산 신청 화면을 확인하는 가짜 신청이다. temp_usages.sql 다음에 넣는다.
-- 직원이 신청하는 화면(C3-4)이 생기면 이 파일을 지운다. AWS에는 절대 적용하지 않는다.
BEGIN;

-- 평소 사용량이 보이도록 지난 석 달 금액을 넣는다
INSERT INTO monthly_usages (month, organization_id, user_id, used_krw)
SELECT (date_trunc('month', now() AT TIME ZONE 'Asia/Seoul') - ago * interval '1 month')::date, organization_id, user_id, used_krw
FROM (VALUES (1, 2, 2, 22000), (1, 2, 7, 46000), (2, 2, 7, 38000), (3, 2, 7, 42000), (1, 2, 8, 24000), (2, 2, 8, 18000), (1, 3, 9, 25000))
    AS fake (ago, organization_id, user_id, used_krw)
ON CONFLICT DO NOTHING;

-- 마케팅팀에 기본 한도가 없으면 넣는다. 한도가 없는 직원은 증액할 것이 없다
INSERT INTO budgets (budget_type, organization_id, monthly_limit_krw, start_month, created_by)
SELECT 'member_default', 3, 30000, date_trunc('month', now() AT TIME ZONE 'Asia/Seoul')::date, 1
WHERE NOT EXISTS (SELECT 1 FROM budgets WHERE budget_type = 'member_default' AND organization_id = 3);

CREATE TEMP TABLE fake ON COMMIT DROP AS
SELECT * FROM (VALUES
    -- 번호, 직원, 조직, 신청 금액, 승인 금액, 기간, 상태, 며칠 전, 사유, 처리 의견
    (1, 7, 2, 30000, NULL, 'this_month', 'pending', 0, '연말 결산 보고서 자동화 작업이 몰려서 이번 달만 더 필요합니다.', NULL),
    (2, 8, 2, 20000, NULL, 'permanent', 'pending', 1, '코드 리뷰를 맡게 되어 매달 쓰는 양이 늘었습니다.', NULL),
    (3, 9, 3, 20000, NULL, 'this_month', 'pending', 1, '1월 캠페인 문구 시안을 이번 주에 여러 벌 만들어야 합니다.', NULL),
    (4, 2, 2, 50000, NULL, 'permanent', 'pending', 2, '팀 문서 검토 업무를 새로 맡았습니다.', NULL),
    (5, 7, 2, 40000, 20000, 'this_month', 'approved', 34, '서비스 점검 기간에 로그 분석이 필요합니다.', '우선 절반만 늘리고 더 필요하면 다시 이야기해요.'),
    (6, 9, 3, 50000, NULL, 'permanent', 'rejected', 20, '더 많이 써 보고 싶습니다.', '어떤 업무에 쓸지 적어서 다시 신청해 주세요.'),
    (7, 8, 2, 10000, NULL, 'this_month', 'canceled', 12, '회의록 정리에 필요합니다.', NULL)
) AS v (no, user_id, organization_id, requested, approved, period, status, ago, reason, comment);

ALTER TABLE fake ADD COLUMN id bigint;
UPDATE fake SET id = nextval(pg_get_serial_sequence('approval_requests', 'id'));

INSERT INTO approval_requests (id, request_type, user_id, organization_id, reason, status, created_at, closed_at)
OVERRIDING SYSTEM VALUE
SELECT id, 'budget', user_id, organization_id, reason, status, now() - ago * interval '1 day' - interval '3 hours',
       CASE WHEN status <> 'pending' THEN now() - ago * interval '1 day' END
FROM fake;

INSERT INTO budget_requests
SELECT id, requested, approved::numeric, period,
       CASE WHEN status = 'approved' THEN (date_trunc('month', now() - ago * interval '1 day') + interval '1 month - 1 day')::date END
FROM fake;

INSERT INTO approval_steps (approval_request_id, step_order, approver_role, status, decided_by, comment, decided_at)
SELECT id, 1, 'team_lead', CASE WHEN status = 'canceled' THEN 'pending' ELSE status END,
       CASE WHEN status IN ('approved', 'rejected') THEN organization_id END, comment,
       CASE WHEN status IN ('approved', 'rejected') THEN now() - ago * interval '1 day' END
FROM fake;

COMMIT;
