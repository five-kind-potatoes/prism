// 시연용 직원 이름. 로그인할 수 있는 직원은 db/dev-seed.sql에 있고, 나머지는 사용 기록(db/demo-stats.sql)에만 있다.
// 직원 표가 생기면 이 파일을 지우고, 이름은 콘솔 API에서 받는다.
const NAMES: Record<string, string> = {
  'emp-001': '관리자',
  'emp-014': '김지훈',
  'emp-022': '이서연',
  'emp-027': '박민재',
  'emp-031': '최유진',
  'emp-035': '정하늘',
  'emp-038': '한지우',
  'emp-041': '오현우',
  'emp-052': '윤가은',
}

/** 이름을 모르는 직원은 받은 사번을 그대로 보인다 */
export const employeeName = (id: string | null) => (id === null ? null : (NAMES[id] ?? id))
