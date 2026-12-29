// 임시 로그인. 진짜 로그인이 생기면 이 파일을 지운다.
// 번호와 조직은 db/dev/temp_organizations_users.sql의 가짜 직원과 같다.
export type Login = { id: number; label: string; role: 'admin' | 'team_lead'; organizationId: number }

const LOGINS: Login[] = [
  { id: 1, label: '관리자 (AX 관리자)', role: 'admin', organizationId: 1 },
  { id: 2, label: '개발팀장', role: 'team_lead', organizationId: 2 },
  { id: 3, label: '마케팅팀장', role: 'team_lead', organizationId: 3 },
]

/** 평소에는 관리자다. 팀장 화면은 주소에 ?login=2(개발팀장)나 ?login=3(마케팅팀장)을 붙여 본다 */
export const LOGIN = LOGINS.find((l) => String(l.id) === new URLSearchParams(location.search).get('login')) ?? LOGINS[0]

/** 왼쪽 아래에 보이는 계정. 계정 기능이 아직 없어 예시 값이다 */
export const ACCOUNT = LOGIN.role === 'admin' ? { name: '관리자', email: 'admin@prism.co.kr' } : { name: LOGIN.label, email: `lead${LOGIN.id}@prism.co.kr` }
