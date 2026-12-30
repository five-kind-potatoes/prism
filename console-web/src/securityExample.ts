// 보안총괄의 예시 값. 아직 서버에 연결하지 않았다.
// 질문 원문은 게이트웨이가 저장하지 않는다(db/migrations/00003). 그래서 시각, 업무, 종류, 개수만 보여준다.

export type Level = '심각' | '주의'
/** 걸린 요청 하나. request_logs의 created_at, task_name, personal_info와 같은 내용이다 */
export type Hit = { time: string; task: string; kind: string; count: number }
type Base = { id: number; level: Level; title: string; team: string; time: string }
/** 관리자가 판단할 일. 종류마다 고를 수 있는 처리가 다르다 */
export type Task =
  | (Base & { type: 'info'; user: string; kind: string; monthCount: number; pastBlocks: number; hits: Hit[] })
  | (Base & { type: 'login'; user: string; count: number })
  | (Base & { type: 'guard'; guard: string })

/** 가드레일 하나. offTeams는 적용하기로 한 팀 가운데 꺼진 팀이다. 처음부터 일부 팀에만 쓰는 것은 꺼진 것이 아니다 */
export type Guard = { name: string; offTeams: string[] }
export type BlockedUser = { id: number; user: string; team: string; reason: string; since: string }

export const TASKS: Task[] = [
  {
    id: 1, type: 'info', level: '심각', title: '김OO 주민등록번호 5회 차단', team: '마케팅팀', time: '오늘 14:20', user: '김OO', kind: '주민등록번호', monthCount: 8, pastBlocks: 0,
    hits: [
      { time: '14:20', task: '고객 안내문 작성', kind: '주민등록번호', count: 1 },
      { time: '14:05', task: '고객 정보 정리', kind: '주민등록번호', count: 3 },
      { time: '13:52', task: '고객 정보 정리', kind: '주민등록번호', count: 12 },
      { time: '11:30', task: '고객 정보 정리', kind: '주민등록번호', count: 1 },
      { time: '10:07', task: '신청서 작성', kind: '주민등록번호', count: 1 },
    ],
  },
  { id: 2, type: 'login', level: '심각', title: '박OO 로그인 5회 실패', team: '영업팀', time: '오늘 11:05', user: '박OO', count: 5 },
  { id: 3, type: 'guard', level: '주의', title: '마케팅팀 금지어 검사 꺼짐', team: '마케팅팀', time: '어제 17:40', guard: '금지어' },
  {
    id: 4, type: 'info', level: '주의', title: '이OO 카드번호 3회 차단', team: '개발팀', time: '어제 10:12', user: '이OO', kind: '카드번호', monthCount: 3, pastBlocks: 0,
    hits: [
      { time: '10:12', task: '결제 오류 확인', kind: '카드번호', count: 1 },
      { time: '10:09', task: '결제 오류 확인', kind: '카드번호', count: 1 },
      { time: '09:58', task: '결제 오류 확인', kind: '카드번호', count: 2 },
    ],
  },
  {
    id: 5, type: 'info', level: '주의', title: '한OO 주민등록번호 3회 차단', team: '인사팀', time: '12월 28일 16:31', user: '한OO', kind: '주민등록번호', monthCount: 4, pastBlocks: 1,
    hits: [
      { time: '16:31', task: '인사 서류 요약', kind: '주민등록번호', count: 1 },
      { time: '16:20', task: '인사 서류 요약', kind: '주민등록번호', count: 1 },
      { time: '15:44', task: '인사 서류 요약', kind: '주민등록번호', count: 2 },
    ],
  },
  { id: 6, type: 'login', level: '주의', title: '윤OO 로그인 5회 실패', team: '개발팀', time: '12월 28일 09:02', user: '윤OO', count: 5 },
]

export const GUARDS: Guard[] = [
  { name: '주민등록번호', offTeams: [] },
  { name: '카드번호', offTeams: [] },
  { name: '전화번호', offTeams: [] },
  { name: '이메일', offTeams: [] },
  { name: '계좌번호', offTeams: ['영업팀'] },
  { name: '여권번호', offTeams: [] },
  { name: '운전면허번호', offTeams: [] },
  { name: '비밀 키', offTeams: [] },
  { name: '금지어', offTeams: ['마케팅팀'] },
  { name: '고객번호', offTeams: [] },
  { name: '계약번호', offTeams: [] },
  { name: '사내 프로젝트명', offTeams: [] },
]

export const BLOCKED: BlockedUser[] = [
  { id: 101, user: '최OO', team: '영업팀', reason: '계정 도용 의심', since: '12월 29일' },
  { id: 102, user: '정OO', team: '개발팀', reason: '카드번호 반복 입력', since: '12월 26일' },
]

export const WEEK = { blocked: 12, masked: 48 }

/** 보안총괄에서 고른 처리. 작업 기록의 보안 탭에 그대로 남는다 */
export const RESULTS = ['확인 완료', '잘못 찾음', '사용자 차단', '차단 해제', '검사 켜기', '꺼진 상태 유지', '다시 열기'] as const
export type Result = (typeof RESULTS)[number]
/** 처리한 일 하나. task는 처리할 때의 내용이고, 차단 해제처럼 할 일에서 시작하지 않은 처리에는 없다 */
export type SecurityRecord = { id: number; result: Result; title: string; team: string; by: string; time: string; reason?: string; task?: Task }

export const RECORDS: SecurityRecord[] = [
  { id: 4, result: '사용자 차단', title: '최OO 로그인 5회 실패', team: '영업팀', by: '관리자', time: '12월 29일 15:22', reason: '계정 도용 의심' },
  {
    id: 3, result: '잘못 찾음', title: '강OO 카드번호 3회 차단', team: '영업팀', by: '김지훈', time: '12월 28일 13:40',
    task: {
      id: 21, type: 'info', level: '주의', title: '강OO 카드번호 3회 차단', team: '영업팀', time: '12월 28일 11:18', user: '강OO', kind: '카드번호', monthCount: 3, pastBlocks: 0,
      hits: [
        { time: '11:18', task: '견적서 작성', kind: '카드번호', count: 1 },
        { time: '11:12', task: '견적서 작성', kind: '카드번호', count: 1 },
        { time: '11:05', task: '견적서 작성', kind: '카드번호', count: 1 },
      ],
    },
  },
  { id: 2, result: '검사 켜기', title: '개발팀 전화번호 검사 꺼짐', team: '개발팀', by: '관리자', time: '12월 27일 09:30' },
  { id: 1, result: '사용자 차단', title: '정OO 카드번호 6회 차단', team: '개발팀', by: '관리자', time: '12월 26일 17:05', reason: '카드번호 반복 입력' },
  { id: 0, result: '꺼진 상태 유지', title: '영업팀 계좌번호 검사 꺼짐', team: '영업팀', by: '김지훈', time: '12월 24일 10:20' },
]
