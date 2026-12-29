import { AiStatusCard } from './AiStatus'
import { teamOf } from './aiExample'
import { type HomeBudget, homeApi, type Organization } from './api'
import { won } from './format'
import { GatewayNumbers } from './GatewayNumbers'
import { useLoad, Waiting } from './load'
import { Meter } from './Meter'
import { pageLink } from './menu'
import { ModelShare } from './ModelShare'
import { IssuesCard } from './RecentRequests'
import { Rows } from './Rows'
import { USAGE_PAGE } from './UsagePage'
import type { Login } from './tempLogin'

/**
 * 홈. MVP(feat/mvp)가 저장하는 값만 보여준다: 운영 지표, 예산, 주요 이슈, 모델 상태, 가장 많이 쓴 모델.
 * 뺀 카드는 UsageCards.tsx와 HomeTasks.tsx에 남아 있다. notice는 볼 수 없는 신청을 눌러 되돌아왔을 때의 안내다
 */
export function HomePage({ login, notice }: { login: Login; notice: string }) {
  const budget = useLoad(homeApi(login.id).budget)
  const isAdmin = login.role === 'admin' // 팀장은 자기 팀만 본다
  return (
    <>
      {notice && (
        <p role="alert" className="notice warn page-error">
          {notice}
        </p>
      )}
      {budget.data ? (
        <GatewayNumbers budget={budget.data} team={teamOf(login)} />
      ) : (
        <section className="card gateway-card gateway-waiting">
          <h2>운영 지표</h2>
          <Waiting {...budget} />
        </section>
      )}
      <div className="home-two">
        <section className="card budget-card">
          <div className="card-head">
            <h2>{isAdmin ? '이번 달 예산' : '우리 팀 예산'}</h2>
            <a className="fixed" href={pageLink('예산/예산 배분')}>
              예산 배분 보기
            </a>
          </div>
          {budget.data ? <Budget budget={budget.data} isAdmin={isAdmin} /> : <Waiting {...budget} />}
        </section>
        <IssuesCard team={teamOf(login)} />
      </div>
      <div className={isAdmin ? 'home-two' : ''}>
        {isAdmin && <AiStatusCard />}
        <section className="card share-card">
          <div className="card-head">
            <h2>
              가장 많이 쓴 모델 <span className="small muted">이번 달</span>
            </h2>
            <a className="fixed" href={pageLink(USAGE_PAGE)}>
              통계 보기
            </a>
          </div>
          {budget.data ? <ModelShare budget={budget.data} team={teamOf(login)} /> : <Waiting {...budget} />}
        </section>
      </div>
    </>
  )
}

/** 바로 아래 팀들의 한도와 쓴 금액을 더한다. MVP에는 회사 전체 한도가 없고 팀 예산만 있다. 비율과 단계는 서버와 같은 방법으로 센다 */
function sumOfTeams({ total, organizations }: HomeBudget): Pick<Organization, 'monthly_limit_krw' | 'used_krw' | 'usage_percent' | 'limit_step'> {
  const teams = organizations.filter((o) => o.parent_id === total.organization_id)
  const used = teams.reduce((sum, o) => sum + o.used_krw, 0)
  if (teams.some((o) => o.monthly_limit_krw === null)) return { monthly_limit_krw: null, used_krw: used, usage_percent: null, limit_step: 0 }
  const limit = teams.reduce((sum, o) => sum + o.monthly_limit_krw!, 0)
  const percent = limit > 0 ? Math.floor((used / limit) * 100) : null
  return { monthly_limit_krw: limit, used_krw: used, usage_percent: percent, limit_step: ([100, 90, 80] as const).find((step) => (percent ?? 0) >= step) ?? 0 }
}

function Budget({ budget, isAdmin }: { budget: HomeBudget; isAdmin: boolean }) {
  const { organizations } = budget
  const total = isAdmin ? sumOfTeams(budget) : budget.total
  const limit = total.monthly_limit_krw
  const left = limit === null ? null : limit - total.used_krw
  return (
    <>
      <div className="budget-total">
        <span className="muted">{left === null ? '쓴 금액' : left < 0 ? '한도를 넘은 금액' : '남은 금액'}</span>
        <strong className={left !== null && left < 0 ? 'over' : ''}>{won(left === null ? total.used_krw : Math.abs(left))}</strong>
        <span className="muted">{limit === null ? '한도 없음' : `${isAdmin ? '팀 한도 합계 ' : ''}${won(limit)} 가운데 ${total.usage_percent}% 사용`}</span>
        <Meter percent={total.usage_percent} step={total.limit_step} label="이번 달 한도 사용률" />
      </div>
      {isAdmin && (
        <Rows items={organizations} unit="곳">
          {(o) => <OrganizationRow key={o.organization_id} organization={o} />}
        </Rows>
      )}
    </>
  )
}

function OrganizationRow({ organization: o }: { organization: Organization }) {
  return (
    <li>
      {/* 조직별 예산현황(A3-4) 화면이 생기면 그쪽으로 바꾼다 */}
      <a className="budget-row" href={pageLink('예산/예산 배분', o.organization_id)}>
        <span className="one-line">{o.name}</span>
        <Meter percent={o.usage_percent} step={o.limit_step} label={`${o.name} 한도 사용률`} />
        <span className={o.limit_step > 0 ? `step-text-${o.limit_step}` : ''}>{o.usage_percent === null ? '한도 없음' : `${o.usage_percent}%`}</span>
        <span className="small muted">
          {won(o.used_krw)}
          {o.monthly_limit_krw !== null && ` / ${won(o.monthly_limit_krw)}`}
        </span>
      </a>
    </li>
  )
}
