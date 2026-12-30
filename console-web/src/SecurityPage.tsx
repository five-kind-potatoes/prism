import { ChevronRight, CircleCheck, TriangleAlert } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { consoleApi, type Privacy, type SecurityTask } from './consoleApi'
import { today } from './format'
import { useLoad, Waiting } from './load'
import { pageLink } from './menu'
import { PRIVACY, privacyStart, REQUEST_PAGE } from './RecentRequests'
import { securityRecordsLink } from './AccountPage'
import { Fact, LevelLabel, ReviewDialog, useToast, whereLabel } from './SecurityDialog'

export const SECURITY_PAGE = '보안/보안총괄'
/** 관리자가 판단할 일을 먼저 보여준다. 숫자는 맨 아래에 요약만 두고 자세한 것은 보안통계로 보낸다 */
export function SecurityPage({ myNo }: { myNo: string }) {
  const loaded = useLoad(consoleApi.security)
  const { data } = loaded
  const [review, setReview] = useState<SecurityTask | null>(null)
  const [toast, setMessage] = useToast()
  return (
    <>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && (
        <div className="security">
          <section className="card">
            <Title to={securityRecordsLink} hint="처리 기록 보기">
              처리할 일 <span className="muted">{data.tasks.length}</span>
            </Title>
            {data.tasks.length === 0 && <p className="muted home-empty">처리할 일 없음</p>}
            <ul className="rows security-tasks" tabIndex={0} aria-label="처리할 일 목록">
              {data.tasks.map((task) => (
                <li key={task.id} className="security-task">
                  <LevelLabel level={task.level} />
                  <span>
                    <b>{task.title}</b>
                    <span className="small muted">{whereLabel(task)}</span>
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
              <Fact name="가드레일" value={`${data.guardrails.length}개`} />
              <Fact name="꺼진 검사" value={`${data.off_checks.length}개`} />
            </dl>
            <ul className="rows security-short" tabIndex={0} aria-label="보호 상태 목록">
              {data.off_checks.map((check) => (
                <li key={check} className="security-guard off">
                  <TriangleAlert size={16} aria-hidden />
                  <span>{check}</span>
                </li>
              ))}
              {/* 팀마다 다르게 적용하는 정책이 아직 없어서 가드레일은 모든 팀에 적용된다 */}
              {data.guardrails.map(({ name, checks, log_only }) => (
                <li key={name} className={`security-guard ${checks ? '' : 'off'}`}>
                  {checks ? <CircleCheck size={16} aria-hidden /> : <TriangleAlert size={16} aria-hidden />}
                  <span>{name}</span>
                  <span className="muted">{checks ? `${checks}개 검사 · 전체 팀` : log_only ? '기록만 함' : '검사 없음'}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}
      <Week />
      {review && (
        <ReviewDialog
          task={review}
          isOwn={review.person === myNo}
          onClose={() => {
            setReview(null)
            loaded.retry() // 처리하지 못했으면 그사이 바뀐 것이므로 닫을 때도 다시 읽는다
          }}
          onDone={(result) => {
            setMessage(`${result} · 작업 기록에 저장`)
            setReview(null)
            loaded.retry()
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
