import type { Role } from './consoleApi'

/** 콘솔에서 할 수 있는 일을 정하는 역할. 실제로 막는 것은 서버(app/auth.py의 ROLES)다 */
export const ROLES: { id: Role; name: string; about: string }[] = [
  { id: 'admin', name: '전체 관리자', about: '콘솔의 모든 기능. 회사 전체' },
  { id: 'org_manager', name: '조직 관리자', about: '팀장, 본부장용. 맡은 조직의 예산과 한도, 예산 신청 승인, Prism 키, AI 사용 기록, 통계. 재무 예산 올리기는 제외' },
  { id: 'budget_manager', name: '예산 관리자', about: '맡은 조직의 예산 조회와 변경, 예산 신청 승인, 통계 조회' },
  { id: 'developer', name: '개발자', about: '맡은 조직의 Prism 키 조회와 발급, AI 사용 기록 조회, 모델 조회' },
  { id: 'security_admin', name: '보안 관리자', about: '보안총괄 처리, 가드레일과 정책 변경, 보안 예외 승인, AI 사용 기록과 Prism 키 조회. 회사 전체' },
  { id: 'auditor', name: '감사자', about: '작업 기록, AI 사용 기록, 정책, 예산, 통계를 보기만 가능. 회사 전체' },
  { id: 'employee', name: '일반 사용자', about: '콘솔에서는 내 페이지만 사용' },
]
export const roleName = (id: Role) => ROLES.find((role) => role.id === id)?.name ?? id
/** 맡을 조직을 고르지 않고 회사 전체를 맡는 역할 */
export const isCompany = (id: Role) => id === 'admin' || id === 'security_admin' || id === 'auditor'
/** 맡을 조직을 골라야 하는 역할 */
export const hasScope = (id: Role) => !isCompany(id) && id !== 'employee'
