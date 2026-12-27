// 임시 로그인. 진짜 로그인이 생기면 이 파일을 지운다.
// 번호와 조직은 db/dev/temp_organizations_users.sql의 가짜 직원과 같다.
export type Login = { id: number; label: string; role: 'admin' | 'team_lead'; organizationId: number }

export const LOGINS: Login[] = [
  { id: 1, label: '관리자 (AX 관리자)', role: 'admin', organizationId: 1 },
  { id: 2, label: '개발팀장', role: 'team_lead', organizationId: 2 },
  { id: 3, label: '마케팅팀장', role: 'team_lead', organizationId: 3 },
]
