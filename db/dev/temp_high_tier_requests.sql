-- 임시 파일. 고성능 업무 신청 화면을 확인하는 가짜 신청이다. temp_budget_requests.sql과 temp_models_work_usages.sql 다음에 넣는다.
-- 직원이 신청하는 화면(C3-3)이 생기면 이 파일을 지운다. AWS에는 절대 적용하지 않는다.
BEGIN;

-- 기본 모델로 쓴 양. 금액은 temp_budget_requests.sql에 넣은 직원의 한 달 금액보다 작다
INSERT INTO work_usages
SELECT (date_trunc('month', now() AT TIME ZONE 'Asia/Seoul') - ago * interval '1 month')::date, user_id, w.id, input, output,
       (input * 1000.0 + output * 5000.0) / 1000000
FROM (VALUES (1, 7, '코드 리뷰', 4000000, 800000), (2, 7, '코드 리뷰', 3000000, 600000), (1, 8, '오류 원인 찾기', 2000000, 400000),
             (1, 9, '광고 문구 작성', 5000000, 1500000), (1, 2, '설계 검토', 1500000, 300000))
    AS fake (ago, user_id, work, input, output)
JOIN work_types w ON w.name = fake.work;

CREATE TEMP TABLE fake ON COMMIT DROP AS
SELECT * FROM (VALUES
    -- 직원, 조직, 업무, 업무 설명, 원한 날(며칠 뒤), 승인한 날(며칠 뒤), 상태, 며칠 전, 사유, 처리 의견
    (7, 2, '코드 리뷰', NULL, 35, NULL, 'pending', 0, '결제 코드를 고치는 동안 놓치는 오류가 없도록 더 꼼꼼한 리뷰가 필요합니다.', NULL),
    (8, 2, '오류 원인 찾기', NULL, 60, NULL, 'pending', 1, '장애 원인을 계속 찾아야 해서 기간을 늘려 주세요.', NULL),
    (9, 3, '광고 문구 작성', NULL, 28, NULL, 'pending', 1, '1월 캠페인 문구를 여러 방향으로 다듬어야 합니다.', NULL),
    (2, 2, '설계 검토', NULL, 90, NULL, 'pending', 2, '새 서비스 구조를 검토하고 있습니다.', NULL),
    (7, 2, '직접 설명 쓰기', '사내 발표 대본 다듬기', 20, NULL, 'pending', 3, '연말 발표를 준비하고 있습니다.', NULL),
    (8, 2, '오류 원인 찾기', NULL, 10, 5, 'approved', 25, '서비스 장애 원인을 찾고 있습니다.', '우선 연말까지 써 보고 더 필요하면 연장해 주세요.'),
    (9, 3, '번역', NULL, -20, -20, 'approved', 50, '해외 고객사 자료를 번역합니다.', NULL),
    (9, 3, '시장 조사 정리', NULL, 40, NULL, 'rejected', 15, '좋은 모델을 써 보고 싶습니다.', '어떤 답이 부족했는지 적어서 다시 신청해 주세요.')
) AS v (user_id, organization_id, work, custom_work, wanted, allowed, status, ago, reason, comment);

ALTER TABLE fake ADD COLUMN id bigint;
UPDATE fake SET id = nextval(pg_get_serial_sequence('approval_requests', 'id'));

INSERT INTO approval_requests (id, request_type, user_id, organization_id, reason, status, created_at, closed_at)
OVERRIDING SYSTEM VALUE
SELECT id, 'high_tier', user_id, organization_id, reason, status, now() - ago * interval '1 day' - interval '3 hours',
       CASE WHEN status <> 'pending' THEN now() - ago * interval '1 day' END
FROM fake;

INSERT INTO high_tier_requests
SELECT f.id, w.id, custom_work, (now() AT TIME ZONE 'Asia/Seoul')::date + wanted, (now() AT TIME ZONE 'Asia/Seoul')::date + allowed::int
FROM fake f JOIN work_types w ON w.name = f.work;

INSERT INTO approval_steps (approval_request_id, step_order, approver_role, status, decided_by, comment, decided_at)
SELECT id, 1, 'team_lead', status, CASE WHEN status <> 'pending' THEN organization_id END, comment,
       CASE WHEN status <> 'pending' THEN now() - ago * interval '1 day' END
FROM fake;

COMMIT;
