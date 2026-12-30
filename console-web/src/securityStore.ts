import { useSyncExternalStore } from 'react'
import { BLOCKED, type BlockedUser, type Guard, GUARDS, RECORDS, type Result, type SecurityRecord, type Task, TASKS } from './securityExample'

// 보안총괄, 차단된 사용자, 작업 기록의 보안 탭이 함께 쓰는 예시 값. 화면을 옮겨 다녀도 남고, 새로고침하면 처음으로 돌아간다.
// 서버와 연결하면 이 파일 대신 API를 쓴다.
type State = { tasks: Task[]; guards: Guard[]; blocked: BlockedUser[]; records: SecurityRecord[] }
let state: State = { tasks: TASKS, guards: GUARDS, blocked: BLOCKED, records: RECORDS }
const listeners = new Set<() => void>()

function change(next: Partial<State>) {
  state = { ...state, ...next }
  for (const listener of listeners) listener()
}
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}
export const useSecurity = () => useSyncExternalStore(subscribe, () => state)

/** 기록은 더하기만 한다. 되돌린 일도 새 기록으로 남긴다 */
function withRecord(record: Omit<SecurityRecord, 'id' | 'time'>): SecurityRecord[] {
  const time = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return [{ ...record, id: Math.max(0, ...state.records.map(({ id }) => id)) + 1, time: `오늘 ${time}` }, ...state.records]
}

export function finishTask(task: Task, result: Result, by: string, reason?: string) {
  const next: Partial<State> = {
    tasks: state.tasks.filter(({ id }) => id !== task.id),
    records: withRecord({ result, title: task.title, team: task.team, by, reason, task }),
  }
  if (result === '사용자 차단' && task.type === 'info') next.blocked = [{ id: task.id, user: task.user, team: task.team, reason: reason ?? '', since: '오늘' }, ...state.blocked]
  if (result === '검사 켜기' && task.type === 'guard') next.guards = state.guards.map((guard) => (guard.name === task.guard ? { ...guard, offTeams: guard.offTeams.filter((team) => team !== task.team) } : guard))
  change(next)
}

export function releaseUser(person: BlockedUser, by: string) {
  change({
    blocked: state.blocked.filter(({ id }) => id !== person.id),
    records: withRecord({ result: '차단 해제', title: `${person.user} 차단 해제`, team: person.team, by }),
  })
}

/** 판단만 남긴 처리는 다시 열 수 있다. 차단은 차단된 사용자 화면의 차단 해제로, 켠 검사는 다시 끄는 것으로 되돌린다 */
const REOPENABLE: Result[] = ['확인 완료', '잘못 찾음', '꺼진 상태 유지']
/** 다시 열 할 일. 같은 일이 이미 열려 있거나 그 뒤에 다시 처리했으면 없다 */
export function reopenable({ tasks, records }: State, { id, result, task }: SecurityRecord): Task | undefined {
  if (!task || !REOPENABLE.includes(result) || tasks.some((open) => open.id === task.id)) return
  return records.some((later) => later.id > id && later.task?.id === task.id) ? undefined : task
}
export function reopenTask(task: Task, by: string) {
  change({
    tasks: [...state.tasks, task].sort((a, b) => a.id - b.id),
    records: withRecord({ result: '다시 열기', title: task.title, team: task.team, by, task }),
  })
}
