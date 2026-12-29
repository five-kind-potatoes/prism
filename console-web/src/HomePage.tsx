import { AiStatusCard } from './AiStatus'
import { BUDGET_PAGE, byPercent, percentOf } from './BudgetPage'
import { consoleApi, type TeamUsage } from './consoleApi'
import { dollars } from './format'
import { GatewayNumbers } from './GatewayNumbers'
import { useLoad, Waiting } from './load'
import { Meter, stepOf } from './Meter'
import { pageLink } from './menu'
import { ModelShare } from './ModelShare'
import { IssuesCard } from './RecentRequests'
import { Rows } from './Rows'
import { loadMonth, USAGE_PAGE } from './UsagePage'

export const HOME_PAGE = '홈/홈'

/** 홈. 서버가 저장하는 값만 보여준다: 운영 지표, 예산, 주요 이슈, 모델 상태, 가장 많이 쓴 모델 */
export function HomePage() {
  const usage = useLoad(consoleApi.usage)
  const month = useLoad(loadMonth)
  return (
    <>
      <GatewayNumbers />
      <div className="home-two">
        <section className="card budget-card">
          <div className="card-head">
            <h2>이번 달 예산</h2>
            <a className="fixed" href={pageLink(BUDGET_PAGE)}>
              예산 배분 보기
            </a>
          </div>
          {usage.data ? <Budget usage={usage.data} /> : <Waiting {...usage} />}
        </section>
        <IssuesCard />
      </div>
      <div className="home-two">
        <AiStatusCard />
        <section className="card share-card">
          <div className="card-head">
            <h2>
              가장 많이 쓴 모델 <span className="small muted">이번 달</span>
            </h2>
            <a className="fixed" href={pageLink(USAGE_PAGE)}>
              통계 보기
            </a>
          </div>
          {month.data ? <ModelShare month={month.data} /> : <Waiting {...month} />}
        </section>
      </div>
    </>
  )
}

/** 회사 전체 예산은 없어서 팀 예산을 더해 보여준다 */
function Budget({ usage }: { usage: TeamUsage[] }) {
  if (usage.length === 0) return <p className="muted home-empty">등록된 팀이 없어요.</p>
  const used = usage.reduce((sum, u) => sum + Number(u.used_usd), 0)
  const limit = usage.reduce((sum, u) => sum + Number(u.monthly_budget_usd), 0)
  const percent = limit > 0 ? Math.round((used / limit) * 1000) / 10 : 100
  return (
    <>
      <div className="budget-total">
        <span className="muted">{used > limit ? '예산을 넘은 금액' : '남은 금액'}</span>
        <strong className={used > limit ? 'over' : ''}>{dollars(Math.abs(limit - used))}</strong>
        <span className="muted">
          팀 예산 합계 {dollars(limit)} 가운데 {percent}% 사용
        </span>
        <Meter percent={percent} step={stepOf(percent)} label="이번 달 예산 사용률" />
      </div>
      <Rows items={byPercent(usage)} unit="곳">
        {(u) => {
          const step = stepOf(percentOf(u))
          return (
            <li key={u.team_id}>
              <a className="budget-row" href={pageLink(BUDGET_PAGE)}>
                <span className="one-line">{u.team}</span>
                <Meter percent={percentOf(u)} step={step} label={`${u.team} 예산 사용률`} />
                <span className={step ? `step-text-${step}` : ''}>{u.used_percent === null ? '-' : `${u.used_percent}%`}</span>
                <span className="small muted">
                  {dollars(u.used_usd)} / {dollars(u.monthly_budget_usd)}
                </span>
              </a>
            </li>
          )
        }}
      </Rows>
    </>
  )
}
