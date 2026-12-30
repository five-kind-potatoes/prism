import { ChevronRight, CircleCheck, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { pageLink } from './menu'
import { securityRecordsLink } from './AccountPage'
import { BlockedDialog, LevelLabel, ReviewDialog, useToast } from './SecurityDialog'
import { type BlockedUser, type Task, TEAM_COUNT, WEEK } from './securityExample'
import { finishTask, releaseUser, useSecurity } from './securityStore'

export const SECURITY_PAGE = '보안/보안총괄'

/** 관리자가 판단할 일을 먼저 보여준다. 숫자는 맨 아래에 요약만 두고 자세한 것은 보안통계로 보낸다 */
export function SecurityPage({ myName }: { myName: string }) {
  const { tasks, guards, blocked } = useSecurity()
  const [review, setReview] = useState<Task | null>(null)
  const [person, setPerson] = useState<BlockedUser | null>(null)
  const [toast, setMessage] = useToast()

  const total = WEEK.blocked + WEEK.masked
  return (
    <>
      <p className="notice info">예시 데이터. 서버 미연결.</p>
      <div className="security">
        <section className="card">
          <div className="card-head">
            <h2>
              처리할 일 <span className="muted">{tasks.length}</span>
            </h2>
            <a className="fixed" href={securityRecordsLink}>
              처리 기록 보기
            </a>
          </div>
          {tasks.length === 0 && <p className="muted home-empty">처리할 일 없음</p>}
          <ul className="rows security-tasks" tabIndex={0} aria-label="처리할 일 목록">
            {tasks.map((task) => (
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
      {review && (
        <ReviewDialog
          task={review}
          onClose={() => setReview(null)}
          onDone={(result, reason) => {
            finishTask(review, result, myName, reason)
            setMessage(`${result} · 작업 기록에 저장`)
            setReview(null)
          }}
        />
      )}
      {person && (
        <BlockedDialog
          blocked={person}
          onClose={() => setPerson(null)}
          onRelease={() => {
            releaseUser(person, myName)
            setMessage('차단 해제 · 작업 기록에 저장')
            setPerson(null)
          }}
        />
      )}
      {toast}
    </>
  )
}
