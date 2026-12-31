-- 노트북 전용 테스트 데이터. 키가 저장소에 공개되므로 AWS에서는 실행하지 않는다.
-- 여러 번 실행해도 데이터가 중복되지 않는다.
BEGIN;

CREATE TEMP TABLE seed (team TEXT, service TEXT, key TEXT) ON COMMIT DROP;
INSERT INTO seed VALUES
    -- 시연용 회사 "정글컴퍼니"의 서비스. client-app/server/serviceKeys.cjs가 쓴다.
    -- 터미널에서 질문할 때는 범용 AI 채팅의 키를 쓴다
    ('전사 공용', '범용 AI 채팅', 'prism-local-general'),
    ('전사 공용', '관리자 콘솔', 'prism-local-console'),   -- 가드레일의 문장 시험과 AI 추천
    ('인사팀', '연차·근태 챗봇', 'prism-local-hr-leave'),
    ('IT·총무팀', 'IT·총무 지원 챗봇', 'prism-local-it-helpdesk'),
    ('법무·보안팀', '보안·법무 챗봇', 'prism-local-sec-policy');

INSERT INTO teams (name) SELECT team FROM seed
UNION SELECT '마케팅팀'   -- 서비스는 없고 직원 emp-027만 있는 팀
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

-- 챗봇과 콘솔의 로그인 계정. 비밀번호는 모두 prism-local이다.
-- 연습할 때는 회사 로그인(SSO) 없이도 직원으로 들어가 보게 직원 비밀번호를 켠다. 처음 한 번만 한다
UPDATE login_settings SET is_password_on = true WHERE NOT EXISTS (SELECT 1 FROM login_accounts);

-- 전체 관리자 emp-001은 콘솔을 모두 쓰고, 팀장은 자기 팀의 예산과 통계만 본다. 직원은 필요하면 더 넣는다
INSERT INTO position_permissions (position_id, permission, is_company)
SELECT positions.id, permission, false
FROM positions CROSS JOIN (VALUES ('budget.view'), ('stats.view')) AS given (permission)
WHERE positions.name = '팀장'
  AND NOT EXISTS (SELECT 1 FROM login_accounts)   -- 처음 한 번만. 콘솔에서 바꾼 권한을 되돌리지 않는다
ON CONFLICT DO NOTHING;

INSERT INTO login_accounts (employee_no, name, role, team_id, position_id)
SELECT employee_no, people.name, role, teams.id, positions.id
FROM (VALUES
    ('emp-001', '관리자', 'admin', NULL, NULL),
    ('emp-014', '김지훈', 'employee', 'IT·총무팀', '팀장'),
    ('emp-022', '이서연', 'employee', 'IT·총무팀', '팀원'),
    ('emp-027', '박민재', 'employee', '마케팅팀', '팀원'),
    -- 아래는 사용 기록(demo-stats.sql)에 이름을 보이려고 넣는다. 비밀번호가 없어 로그인하지 못한다
    ('emp-031', '최유진', 'employee', '마케팅팀', '팀원'),
    ('emp-035', '정하늘', 'employee', '인사팀', '팀원'),
    ('emp-038', '한지우', 'employee', 'IT·총무팀', '팀원'),
    ('emp-041', '오현우', 'employee', '인사팀', '팀원'),
    ('emp-052', '윤가은', 'employee', '법무·보안팀', '팀원')
) AS people (employee_no, name, role, team, position)
LEFT JOIN teams ON teams.name = people.team
LEFT JOIN positions ON positions.name = people.position
ON CONFLICT DO NOTHING;

INSERT INTO login_passwords (login_id, account_id, password_hash)
SELECT employee_no, id,
       'scrypt$32768$8$3$ItKLt7/mEJVMVHbCRVxLEA==$SviLqjv9E/gN/MwUhwS53qEPEL0iv0vMrl1YVIuqPys='
FROM login_accounts
WHERE employee_no IN ('emp-001', 'emp-014', 'emp-022', 'emp-027')
  -- 직원 비밀번호를 꺼 두었으면 전체 관리자 것만 넣는다
  AND (role = 'admin' OR (SELECT is_password_on FROM login_settings))
ON CONFLICT DO NOTHING;

COMMIT;
