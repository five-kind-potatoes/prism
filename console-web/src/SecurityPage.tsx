import { CircleCheck, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { pageLink } from './menu'
import { securityRecordsLink } from './AccountPage'
import { Fact, LevelLabel, ReviewDialog, useToast } from './SecurityDialog'
import { type Task, WEEK } from './securityExample'
import { finishTask, useSecurity } from './securityStore'

export const SECURITY_PAGE = '보안/보안총괄'

/** 관리자가 판단할 일을 먼저 보여준다. 숫자는 맨 아래에 요약만 두고 자세한 것은 보안통계로 보낸다 */
export function SecurityPage({ myName }: { myName: string }) {
  const { tasks, guards } = useSecurity()
  const [review, setReview] = useState<Task | null>(null)
  const [toast, setMessage] = useToast()

  const offGuards = guards.filter(({ offTeams }) => offTeams.length > 0) // 가드레일은 계속 늘어나므로 꺼진 것만 이름을 보여준다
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
        <section className="card">
          <div className="card-head">
            <h2>보호 상태</h2>
            <a className="fixed" href={pageLink('보안/가드레일')}>
              가드레일 보기
            </a>
          </div>
          <dl className="security-facts">
            <Fact name="정상 적용" value={`${guards.length - offGuards.length}개`} />
            <Fact name="일부 꺼짐" value={`${offGuards.length}개`} />
          </dl>
          {offGuards.length === 0 && (
            <p className="security-all-on">
              <CircleCheck size={16} aria-hidden /> 꺼진 가드레일 없음
            </p>
          )}
          {offGuards.length > 0 && (
            <ul className="rows security-short" tabIndex={0} aria-label="꺼진 팀이 있는 가드레일">
              {offGuards.map(({ name, offTeams }) => (
                <li key={name} className="security-guard">
                  <TriangleAlert size={16} aria-hidden />
                  <span>{name}</span>
                  <span className="muted one-line" title={offTeams.join(', ')}>
                    {offTeams.join(', ')} 꺼짐
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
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
      {toast}
    </>
  )
}
