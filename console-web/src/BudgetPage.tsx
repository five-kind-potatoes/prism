import { Upload } from 'lucide-react'
import { type ReactNode, useRef, useState } from 'react'
import { BudgetDetail } from './BudgetDetail'
import { BudgetImportDialog } from './BudgetImport'
import { budgetOf, byLimit, handedOut, leftText, type Org, toOrg } from './budgetMath'
import { consoleApi } from './consoleApi'
import { dollars, monthLabel, timeLabel } from './format'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { Meter, stepOf } from './Meter'
import { OrgName, useOrgTree } from './OrgName'
import { inTree } from './orgTree'
import { Rows } from './Rows'

export const BUDGET_PAGE = '예산/예산 배분'

const load = async () => {
  const [teams, usage, services, employees, aliases, alerts, spikes] = await Promise.all([consoleApi.teams(), consoleApi.usage(), consoleApi.services(), consoleApi.employeeLimits(), consoleApi.aliases(), consoleApi.budgetAlerts(), consoleApi.usageAlerts()])
  const [byService, byEmployee] = [byLimit(services), byLimit(employees)]
  const orgs = teams.flatMap((team) => {
    const found = usage.find((u) => u.team_id === team.id) // 두 응답 사이에 등록된 팀은 다음에 읽을 때 나온다
    return found ? [toOrg(team, found, byService, byEmployee)] : []
  })
  return { orgs, aliases, alerts, spikes, month: usage[0]?.month }
}
const plain = (text: string) => text.normalize('NFC').replace(/\s/g, '').toLowerCase()

/** 예산과 한도. 왼쪽 조직도에서 고른 조직의 예산, 서비스, 직원을 오른쪽에서 보고 바꾼다. 볼 수 있는 조직만 서버가 보낸다 */
export function BudgetPage() {
  const loaded = useLoad(load)
  const { data } = loaded
  const [dialog, setDialog] = useState<ReactNode>(null)
  const [picked, setPicked] = useState<number | null>(null)
  const [query, setQuery] = useState('')
  const [isNearOnly, setIsNearOnly] = useState(false)
  const detail = useRef<HTMLDivElement>(null)
  const orgs = data?.orgs ?? []
  const word = plain(query)
  const isFiltered = Boolean(word) || isNearOnly
  const hits = new Set(
    orgs
      .filter((org) => (!isNearOnly || org.step > 0) && [org.name, ...org.services.map((s) => s.name), ...org.people.flatMap((e) => [e.name, e.employee_no])].some((text) => plain(text).includes(word)))
      .map(({ id }) => id),
  )
  const whole = useOrgTree(orgs, true)
  // 찾을 때는 맞는 조직과 그 위 조직만 모두 펴서 보여준다
  const shown = isFiltered ? inTree(whole.tree.filter(({ team, below }) => hits.has(team.id) || below.some(({ id }) => hits.has(id))).map(({ team }) => team)) : whole.shown
  if (!data) return <Waiting {...loaded} />
  const tops = whole.tree.filter(({ depth }) => depth === 0).map(({ team }) => team)
  const current = orgs.find(({ id }) => id === picked) ?? tops[0]
  const used = tops.reduce((total, org) => total + Number(org.used), 0)
  const only = tops.length === 1 ? tops[0] : undefined
  const near = orgs.filter(({ step }) => step > 0).length
  const close = () => {
    setDialog(null)
    loaded.retry()
  }
  function pick(id: number) {
    setPicked(id)
    // 좁은 화면에서는 상세가 목록 아래에 있다
    if (matchMedia('(max-width: 1100px)').matches) requestAnimationFrame(() => detail.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
  }
  return (
    <>
      {loaded.error && <Waiting {...loaded} />}
      <dl className="card summary">
        <div>
          <dt>{only ? `${only.name} 예산` : '예산 합계'}</dt>
          <dd>{only?.budget === null ? '안 정함' : dollars(only?.budget ?? tops.reduce((total, org) => total + budgetOf(org, orgs), 0))}</dd>
        </div>
        <div>
          <dt>이번 달에 쓴 금액</dt>
          <dd>{dollars(used)}</dd>
        </div>
        <div>
          <dt>예산의 80% 이상 쓴 조직</dt>
          <dd>{near}곳</dd>
        </div>
      </dl>
      {!current ? (
        <section className="card">
          <p className="muted home-empty">등록된 팀이 없어요.</p>
        </section>
      ) : (
        <div className={orgs.length > 1 ? 'budget-split' : undefined}>
          {/* 맡은 조직이 하나뿐이면 고를 것이 없다 */}
          {orgs.length > 1 && (
            <section className="card">
              <div className="card-head">
                <h2>
                  조직별 예산 <span className="muted">{data.month && monthLabel(data.month)}</span>
                </h2>
                {can('budget.sync') && (
                  <button onClick={() => setDialog(<BudgetImportDialog onClose={close} />)}>
                    <Upload size={16} aria-hidden /> 예산 올리기
                  </button>
                )}
              </div>
              <div className="filters account-filters">
                <input type="search" aria-label="조직 검색" placeholder="조직, 서비스, 직원 검색" value={query} onChange={(event) => setQuery(event.target.value)} />
                <label className="check">
                  <input type="checkbox" checked={isNearOnly} onChange={(event) => setIsNearOnly(event.target.checked)} />
                  80% 이상만
                </label>
              </div>
              {shown.length === 0 ? (
                <p className="muted home-empty">조건에 맞는 조직이 없어요.</p>
              ) : (
                <table className="usage-table org-table budget-table">
                  <thead>
                    <tr className="small muted">
                      <th>조직 {!isFiltered && whole.toggleAll}</th>
                      <th>쓴 금액 / 예산</th>
                      <th>남은 금액</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((node) => {
                      const org = node.team
                      const isClosed = !isFiltered && whole.closed.has(org.id)
                      const isOver = org.usage.org_budget_usd !== null && handedOut(org, orgs) > Number(org.usage.org_budget_usd)
                      const hidden = isClosed ? node.below.filter(({ step }) => step > 0).length : 0
                      return (
                        <tr key={org.id} className={`${node.below.length > 0 ? 'org-parent' : ''} ${org === current ? 'picked' : ''}`}>
                          <th scope="row">
                            <OrgName node={node} isClosed={isClosed} onToggle={isFiltered ? undefined : () => whole.toggle(org.id)}>
                              <button className="budget-pick" aria-pressed={org === current} onClick={() => pick(org.id)}>
                                {org.name}
                              </button>
                            </OrgName>
                            {isOver && <span className="small budget-reason budget-hidden">예산보다 많이 나눠 줌</span>}
                            {hidden > 0 && <span className="small budget-reason budget-hidden">아래 {hidden}곳 80% 이상</span>}
                          </th>
                          <td data-label="쓴 금액 / 예산">
                            <Spent org={org} />
                          </td>
                          <td data-label="남은 금액">{org.left && org.left.usd <= 0 ? <b className="over">막힘</b> : leftText(org.left)}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </section>
          )}
          <div className={orgs.length > 1 ? 'budget-side' : undefined} ref={detail}>
            <BudgetDetail key={current.id} org={current} orgs={orgs} aliases={data.aliases} open={setDialog} close={close} />
          </div>
        </div>
      )}
      {data.spikes.length > 0 && (
        <section className="card budget-alerts">
          <h2>
            갑자기 늘어난 사용량 <span className="muted">{data.spikes.length}</span>
          </h2>
          <Rows items={data.spikes} unit="건">
            {(a) => (
              <li key={`${a.team}|${a.day}`} className="row provider-row">
                <span>
                  {a.team}
                  <span className="small muted policy-note">
                    하루에 {dollars(a.used_usd)} 사용 · {a.usual_usd === null ? '평소 사용량이 아직 없어 월 예산과 비교' : `평소 하루 ${dollars(a.usual_usd)}`}
                    {a.top_service && a.top_usd && ` · 가장 많이 쓴 곳 ${a.top_service} ${dollars(a.top_usd)}`}
                  </span>
                </span>
                <span className="small muted">{timeLabel(a.created_at)}</span>
              </li>
            )}
          </Rows>
        </section>
      )}
      {data.alerts.length > 0 && (
        <section className="card budget-alerts">
          <h2>
            80% 알림 <span className="muted">{data.alerts.length}</span>
          </h2>
          <Rows items={data.alerts} unit="건">
            {(a) => (
              <li key={`${a.team}|${a.is_org}|${a.created_at}`} className="row provider-row">
                <span>
                  {a.team} {a.is_org && '전체'}
                  <span className="small muted policy-note">
                    {a.is_org ? '아래 조직까지 합친 예산' : '예산'} {dollars(a.budget_usd)} 가운데 {dollars(a.used_usd)} 사용
                  </span>
                </span>
                <span className="small muted">{timeLabel(a.created_at)}</span>
              </li>
            )}
          </Rows>
        </section>
      )}
      {dialog}
    </>
  )
}

/** 쓴 금액과 막대. 예산을 정하지 않은 조직은 막대를 그리지 않는다 */
function Spent({ org: { name, used, budget, percent } }: { org: Org }) {
  const step = stepOf(percent ?? 0)
  return (
    <span className="budget-spent">
      <span>
        {dollars(used)} <span className="muted">/ {budget === null ? '안 정함' : dollars(budget)}</span>
      </span>
      {percent !== null && <Meter percent={percent} step={step} label={`${name} 예산 사용률`} />}
    </span>
  )
}
