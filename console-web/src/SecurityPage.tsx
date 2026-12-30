import { ChevronRight, CircleCheck, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { pageLink } from './menu'
import { BlockedDialog, LevelLabel, ReviewDialog } from './SecurityDialog'
import { BLOCKED, type BlockedUser, GUARDS, type Task, TASKS, TEAM_COUNT, WEEK } from './securityExample'

export const SECURITY_PAGE = '보안/보안총괄'

const FIRST_TASKS = 4

/** 관리자가 판단할 일을 먼저 보여준다. 숫자는 맨 아래에 요약만 두고 자세한 것은 보안통계로 보낸다 */
export function SecurityPage() {
  // 예시 값이라 이 화면에서만 바뀌고, 새로고침하면 처음으로 돌아간다
  const [tasks, setTasks] = useState(TASKS)
  const [guards, setGuards] = useState(GUARDS)
  const [blocked, setBlocked] = useState(BLOCKED)
  const [isAllOpen, setIsAllOpen] = useState(false)
  const [review, setReview] = useState<Task | null>(null)
  const [person, setPerson] = useState<BlockedUser | null>(null)
  const [message, setMessage] = useState('')
  useEffect(() => {
    if (!message) return
    const timer = setTimeout(() => setMessage(''), 3000)
    return () => clearTimeout(timer)
  }, [message])

  function finish(task: Task, text: string) {
    setTasks((before) => before.filter(({ id }) => id !== task.id))
    setReview(null)
    setMessage(text)
  }
  function block(task: Task, reason: string) {
    if (task.type !== 'info') return
    setBlocked((before) => [{ id: task.id, user: task.user, team: task.team, reason, since: '오늘' }, ...before])
    finish(task, `${task.user} 차단 완료`)
  }
  function turnOn(task: Task) {
    if (task.type !== 'guard') return
    setGuards((before) => before.map((guard) => (guard.name === task.guard ? { ...guard, offTeams: guard.offTeams.filter((team) => team !== task.team) } : guard)))
    finish(task, `${task.team} ${task.guard} 검사 켜짐`)
  }

  const shown = isAllOpen ? tasks : tasks.slice(0, FIRST_TASKS)
  const total = WEEK.blocked + WEEK.masked
  return (
    <>
      <p className="notice info">예시 데이터. 서버 미연결.</p>
      <div className="security">
        <section className="card">
          <h2>
            처리할 일 <span className="muted">{tasks.length}</span>
          </h2>
          {tasks.length === 0 && <p className="muted home-empty">처리할 일 없음</p>}
          <ul className="rows">
            {shown.map((task) => (
              <li key={task.id} className="security-task">
                <LevelLabel level={task.level} />
                <span>
                  <b>{task.title}</b>
                  <span className="small muted">
                    {task.team} · {task.time}
                  </span>
                </span>
                <button aria-label={`${task.title} 검토`} onClick={() => setReview(task)}>
                  검토
                </button>
              </li>
            ))}
          </ul>
          {tasks.length > shown.length && (
            <button className="more" onClick={() => setIsAllOpen(true)}>
              전체 보기 ({tasks.length})
            </button>
          )}
        </section>
        <div>
          <section className="card">
            <h2>보호 상태</h2>
            <ul className="rows">
              {guards.map(({ name, offTeams }) => (
                <li key={name} className="security-guard">
                  <span>{name}</span>
                  <span className={offTeams.length ? 'off' : 'on'} title={offTeams.length ? `꺼진 팀: ${offTeams.join(', ')}` : undefined}>
                    {TEAM_COUNT - offTeams.length}/{TEAM_COUNT}팀
                    {offTeams.length ? <TriangleAlert size={16} aria-label="꺼진 팀 있음" /> : <CircleCheck size={16} aria-label="모두 켜짐" />}
                  </span>
                </li>
              ))}
            </ul>
          </section>
          <section className="card">
            <h2>
              차단된 사용자 <span className="muted">{blocked.length}</span>
            </h2>
            {blocked.length === 0 && <p className="muted home-empty">차단된 사용자 없음</p>}
            <ul className="rows">
              {blocked.map((one) => (
                <li key={one.id}>
                  <button className="security-person" onClick={() => setPerson(one)}>
                    <b>{one.user}</b>
                    <span className="muted one-line">{one.reason}</span>
                    <ChevronRight size={16} aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </div>
      <section className="card security-week">
        <div className="card-head">
          <h2>최근 7일</h2>
          <a className="fixed" href={pageLink('통계/보안통계')}>
            보안통계 보기
          </a>
        </div>
        <dl>
          <div>
            <dt>막음</dt>
            <dd>{WEEK.blocked}건</dd>
          </div>
          <div>
            <dt>가림</dt>
            <dd>{WEEK.masked}건</dd>
          </div>
        </dl>
        <div className="security-bar" aria-hidden>
          <i style={{ width: `${(WEEK.blocked / total) * 100}%` }} />
        </div>
      </section>
      {review && <ReviewDialog task={review} onClose={() => setReview(null)} onDone={(text) => finish(review, text)} onBlock={(reason) => block(review, reason)} onTurnOn={() => turnOn(review)} />}
      {person && (
        <BlockedDialog
          blocked={person}
          onClose={() => setPerson(null)}
          onRelease={() => {
            setBlocked((before) => before.filter(({ id }) => id !== person.id))
            setMessage(`${person.user} 차단 해제 완료`)
            setPerson(null)
          }}
        />
      )}
      <div className="toast-area" role="status">
        {message && <p className="toast">{message}</p>}
      </div>
    </>
  )
}
