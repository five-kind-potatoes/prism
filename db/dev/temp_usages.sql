-- 임시 파일. 쓴 금액이 화면에 어떻게 보이는지 확인하는 가짜 자료다. 이번 달(한국 시각)로 넣는다.
-- 게이트웨이가 monthly_usages에 진짜 금액을 더하기 시작하면 이 파일을 지운다.
INSERT INTO monthly_usages (month, organization_id, user_id, used_krw)
SELECT date_trunc('month', now() AT TIME ZONE 'Asia/Seoul')::date, organization_id, user_id, used_krw
FROM (VALUES (2, 7, 41000), (2, 8, 12000), (3, 9, 27000)) AS fake (organization_id, user_id, used_krw);
