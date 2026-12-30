import { ChevronRight, CircleCheck, TriangleAlert } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { consoleApi, type Privacy } from './consoleApi'
import { today } from './format'
import { useLoad, Waiting } from './load'
import { pageLink } from './menu'
import { PRIVACY, privacyStart, REQUEST_PAGE } from './RecentRequests'
import { securityRecordsLink } from './AccountPage'
import { Fact, LevelLabel, ReviewDialog, useToast } from './SecurityDialog'
import { type Task, TEAM_COUNT } from './securityExample'
import { finishTask, useSecurity } from './securityStore'

export const SECURITY_PAGE = '보안/보안총괄'
/** 관리자가 판단할 일을 먼저 보여준다. 숫자는 맨 아래에 요약만 두고 자세한 것은 보안통계로 보낸다 */
export function SecurityPage({ myName }: { myName: string }) {
  const { tasks, guards } = useSecurity()
  const [review, setReview] = useState<Task | null>(null)
  const [toast, setMessage] = useToast()

  const offGuards = guards.filter(({ offTeams }) => offTeams.length > 0) // 가드레일은 계속 늘어나므로 꺼진 것만 이름을 보여준다
  return (
    <>
      <p className="notice info">처리할 일, 보호 상태는 예시 데이터.</p>
      <div className="security">
        <section className="card">
          <Title to={securityRecordsLink} hint="처리 기록 보기">
            처리할 일 <span className="muted">{tasks.length}</span>
          </Title>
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
          <Title to={pageLink('보안/가드레일')} hint="가드레일 보기">
            보호 상태
          </Title>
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
                  <span className="muted" title={`${offTeams.join(', ')} 꺼짐`}>
                    {TEAM_COUNT - offTeams.length}/{TEAM_COUNT}팀 적용 중
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      <Week />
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

/** 카드 제목. 누르면 자세한 화면으로 간다 */
function Title({ to, hint, children }: { to: string; hint: string; children: ReactNode }) {
  return (
    <h2 className="security-link">
      <a href={to} title={hint}>
        {children}
        <ChevronRight size={16} aria-hidden />
      </a>
    </h2>
  )
}

/** 최근 7일에 막거나 가린 요청 수. 누르면 AI 사용 기록에서 그 요청만 본다 */
function Week() {
  const loaded = useLoad(() => consoleApi.stats(privacyStart(), today()))
  const total = loaded.data?.total
  const kinds = Object.keys(PRIVACY) as Privacy[]
  return (
    <section className="card security-week">
      <Title to={pageLink('통계/보안통계')} hint="보안통계 보기">
        최근 7일
      </Title>
      {(!total || loaded.error) && <Waiting {...loaded} />}
      {total && (
        <>
          <ul>
            {kinds.map((id) => (
              <li key={id}>
                <a className={id} href={pageLink(REQUEST_PAGE, id)}>
                  {PRIVACY[id]} <b>{total[id].toLocaleString()}건</b>
                </a>
              </li>
            ))}
          </ul>
          {/* 위의 글자 링크와 같은 곳으로 간다. 키보드와 화면 읽기에는 한 번만 나오게 한다 */}
          <div className="security-bar" aria-hidden>
            {kinds.map((id) => total[id] > 0 && <a key={id} className={id} href={pageLink(REQUEST_PAGE, id)} tabIndex={-1} title={`${PRIVACY[id]} ${total[id]}건`} style={{ flexGrow: total[id] }} />)}
          </div>
        </>
      )}
    </section>
  )
}
