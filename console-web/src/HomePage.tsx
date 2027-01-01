import { AiStatusCard } from './AiStatus'
import { byPercent, percentOf } from './budgetMath'
import { BUDGET_PAGE } from './BudgetPage'
import { BUDGET_REQUEST_PAGE } from './BudgetRequestPage'
import { consoleApi, type TeamUsage } from './consoleApi'
import { dollars } from './format'
import { GatewayNumbers } from './GatewayNumbers'
import { APPROVAL_PAGE } from './ApprovalPage'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { Meter, stepOf } from './Meter'
import { pageLink } from './menu'
import { ModelShare } from './ModelShare'
import { IssuesCard } from './RecentRequests'
import { Rows } from './Rows'
import { loadMonth, USAGE_PAGE } from './UsagePage'

export const HOME_PAGE = '홈/홈'

/** 홈. 서버가 저장하는 값만 보여준다: 운영 지표, 예산, 주요 이슈, 모델 상태, 가장 많이 쓴 모델. 권한이 없는 칸은 뺀다 */
export function HomePage({ waiting }: { waiting: number }) {
  const [seesStats, seesBudget, seesRecords, seesModels] = [can('stats.view'), can('budget.view'), can('record.view'), can('model.view')]
  if (!seesStats && !seesBudget && !seesRecords && !seesModels)
    return (
      <>
        <WaitingNotice count={waiting} />
        <p className="muted">왼쪽 메뉴에서 할 일을 골라 주세요.</p>
      </>
    )
  return (
    <>
      <WaitingNotice count={waiting} />
      {seesStats && <GatewayNumbers />}
      {(seesBudget || seesRecords) && (
        <div className="home-two">
          {seesBudget && <BudgetCard />}
          {seesRecords && <IssuesCard />}
        </div>
      )}
      {(seesModels || seesStats) && (
        <div className="home-two">
          {seesModels && <AiStatusCard />}
          {seesStats && <ShareCard />}
        </div>
      )}
    </>
  )
}

/** 내가 결재할 신청이 있을 때만 보인다 */
const WaitingNotice = ({ count }: { count: number }) =>
  count > 0 && (
    <p className="notice info">
      <a href={pageLink(APPROVAL_PAGE)}>결재대기 {count}건</a>
    </p>
  )

function BudgetCard() {
  const usage = useLoad(consoleApi.usage)
  const waiting = useLoad(() => consoleApi.budgetRequests('pending')).data?.filter((r) => r.state === 'review').length ?? 0 // 결재 중인 것은 아직 승인할 수 없다
  return (
    <section className="card budget-card">
      <div className="card-head">
        <h2>이번 달 예산</h2>
        <a className="fixed" href={pageLink(BUDGET_PAGE)}>
          예산 배분 보기
        </a>
      </div>
      {waiting > 0 && (
        <p className="notice info">
          <a href={pageLink(BUDGET_REQUEST_PAGE)}>승인을 기다리는 예산 신청 {waiting}건</a>
        </p>
      )}
      {usage.data ? <Budget usage={usage.data} /> : <Waiting {...usage} />}
    </section>
  )
}

function ShareCard() {
  const month = useLoad(loadMonth)
  return (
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
