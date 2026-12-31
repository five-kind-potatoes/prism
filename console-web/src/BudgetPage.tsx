import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { type Alias, consoleApi, type EmployeeUsage, type Service, type Team, type TeamUsage } from './consoleApi'
import { dollars, monthLabel, shortNumber, timeLabel } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can, isAdmin } from './login'
import { Meter, Status, stepOf } from './Meter'
import { Rows } from './Rows'

export const BUDGET_PAGE = '예산/예산 배분'

export const ON_LIMIT: Record<Team['on_limit'], [label: string, note: string]> = {
  block: ['차단', '예산을 다 쓰면 다음 달까지 요청을 거절해요.'],
  downgrade: ['저비용 모델로 전환', '예산의 80%부터 저비용 모델이 답하고, 다 쓰면 요청을 거절해요.'],
  notify: ['알림만', '예산을 다 써도 요청을 막지 않아요. 비용이 예산을 넘을 수 있어요.'],
}

/** 예산이 0이면 비율이 없다. 다 쓴 것으로 본다 */
export const percentOf = ({ used_percent }: TeamUsage) => used_percent ?? 100
/** 예산에 가까운 팀부터 */
export const byPercent = (usage: TeamUsage[]) => [...usage].sort((a, b) => percentOf(b) - percentOf(a) || Number(b.used_usd) - Number(a.used_usd))

const load = async () => {
  const [teams, usage, services, employees, aliases, alerts] = await Promise.all([consoleApi.teams(), consoleApi.usage(), consoleApi.services(), consoleApi.employeeLimits(), consoleApi.aliases(), consoleApi.budgetAlerts()])
  const rows = byPercent(usage).flatMap((u) => {
    const team = teams.find(({ id }) => id === u.team_id) // 두 응답 사이에 등록된 팀은 다음에 읽을 때 나온다
    return team ? [{ team, usage: u }] : []
  })
  return { rows, services: byLimit(services), employees: byLimit(employees), aliases, alerts }
}

type Limited = Service | EmployeeUsage | OrgSum
type OrgSum = { name: string; limit_usd: string | null; used_usd: string; used_percent: number | null }
/** 실제로 적용되는 한도. 직원은 따로 정하지 않았으면 팀의 기본 한도다 */
const limitOf = (item: Limited) => ('limit_usd' in item ? item.limit_usd : item.monthly_limit_usd)
/** 한도가 0이면 비율이 없다. 다 쓴 것으로 본다. 한도가 없으면 null이다 */
const limitPercent = (item: Limited) => (limitOf(item) === null ? null : (item.used_percent ?? 100))
/** 한도에 가까운 것부터. 한도가 없으면 많이 쓴 것부터 뒤에 둔다 */
const byLimit = <T extends Limited>(items: T[]) => [...items].sort((a, b) => (limitPercent(b) ?? -1) - (limitPercent(a) ?? -1) || Number(b.used_usd) - Number(a.used_usd))

const PAYER: Record<Service['billed_to'], [label: string, note: string]> = {
  owner_team: ['운영하는 팀', '누가 질문해도 이 서비스를 운영하는 팀의 예산에서 나가요.'],
  user_team: ['질문한 직원의 팀', '질문한 직원이 속한 팀의 예산에서 나가고, 직원 한도에도 들어가요. 사번이 없거나 직원 명단에 없는 사람의 요청은 거절해요.'],
}
/** 직원용 키를 모아 둔 서비스. 서버의 app/teams.py와 같다. 항상 키 주인의 팀이 비용을 낸다 */
const EMPLOYEE_SERVICE = '직원용 키'

/** 팀마다 이번 달 예산을, 서비스와 직원마다 한도를 정한다. 바꾸면 다음 요청부터 바로 적용된다 */
export function BudgetPage() {
  const loaded = useLoad(load)
  const { data } = loaded
  const [team, setTeam] = useState<Team | null>(null)
  const [service, setService] = useState<Service | null>(null)
  const [employee, setEmployee] = useState<EmployeeUsage | null>(null)
  const [org, setOrg] = useState<TeamUsage | null>(null)
  const [defaultsOf, setDefaultsOf] = useState<Team | null>(null)
  const [employeeTeam, setEmployeeTeam] = useState('')
  if (!data) return <Waiting {...loaded} />
  const { rows, services, employees, alerts } = data
  // 아래 조직이 있거나 조직 전체 예산을 정한 곳만 합계를 보여준다. 팀만 있는 회사에는 나오지 않는다
  const orgs = rows.map(({ usage }) => usage).filter((u) => u.below > 0 || u.org_budget_usd !== null).sort((a, b) => b.below - a.below)
  const shownTeam = rows.find(({ team: t }) => String(t.id) === employeeTeam)?.team
  const shownEmployees = employees.filter((e) => !shownTeam || e.team_id === shownTeam.id)
  const sum = (of: (u: TeamUsage) => string) => rows.reduce((total, { usage }) => total + Number(of(usage)), 0)
  const [used, budget] = [sum((u) => u.used_usd), sum((u) => u.monthly_budget_usd)]
  return (
    <>
      {loaded.error && <Waiting {...loaded} />}
      <dl className="card summary">
        <div>
          <dt>이번 달 예산에서 쓴 금액</dt>
          <dd>{dollars(used)}</dd>
          <dd className="note">공급사가 알려준 실제 비용 {dollars(sum((u) => u.cost_usd))}</dd>
        </div>
        <div>
          <dt>팀 예산 합계</dt>
          <dd>{dollars(budget)}</dd>
          <dd className="note">{rows.length}개 팀</dd>
        </div>
        <div>
          <dt>예산의 80% 이상 쓴 팀</dt>
          <dd>{rows.filter(({ usage }) => percentOf(usage) >= 80).length}곳</dd>
        </div>
      </dl>
      <section className="card">
        <h2>
          팀별 예산 <span className="muted">{rows[0] && monthLabel(rows[0].usage.month)}</span>
        </h2>
        <p className="muted">매달 1일 0시에 새로 시작해요. 아직 답변 중인 요청은 들어 있지 않아요.</p>
        {rows.length === 0 && <p className="muted home-empty">등록된 팀이 없어요.</p>}
        <ul className="rows">
          {rows.map(({ team: t, usage }) => {
            const step = stepOf(percentOf(usage))
            return (
              <li key={t.id} className="team-budget">
                <span>
                  <b>{t.name}</b> <Status step={step} />
                  <span className="small muted policy-note">
                    {ON_LIMIT[t.on_limit][0]}
                    {t.on_limit === 'downgrade' && ` (${t.low_cost_alias})`} · 분당 {t.requests_per_minute.toLocaleString('ko-KR')}회, {shortNumber(t.tokens_per_minute)} 토큰
                  </span>
                </span>
                <span>
                  <span className="row small">
                    <span>
                      {dollars(usage.used_usd)} <span className="muted">/ {dollars(t.monthly_budget_usd)}</span>
                    </span>
                    <span className={step ? `step-text-${step}` : 'muted'}>{usage.used_percent === null ? '예산 없음' : `${usage.used_percent}%`}</span>
                  </span>
                  <Meter percent={percentOf(usage)} step={step} label={`${t.name} 예산 사용률`} />
                </span>
                {can('budget.edit', t.id) && (
                  <button aria-label={`${t.name} 예산 변경`} onClick={() => setTeam(t)}>
                    변경
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      </section>
      {orgs.length > 0 && (
        <section className="card budget-alerts">
          <h2>
            조직 전체 예산 <span className="muted">{monthLabel(orgs[0].month)}</span>
          </h2>
          <p className="muted">아래 조직이 쓴 금액까지 모두 합쳐요. 예산을 넘으면 팀 예산이 남아 있어도 아래 팀의 요청을 모두 거절해요.</p>
          <ul className="rows">
            {orgs.map((u) => (
              <LimitRow
                key={u.team_id}
                item={{ name: u.team, limit_usd: u.org_budget_usd, used_usd: u.org_used_usd, used_percent: u.org_used_percent }}
                note={`아래 조직 ${u.below}개`}
                label={`${u.team} 조직 전체`}
                kind="예산"
                onEdit={can('budget.edit', u.team_id) ? () => setOrg(u) : undefined}
              />
            ))}
          </ul>
        </section>
      )}
      <section className="card budget-alerts">
        <h2>
          서비스별 한도 <span className="muted">{rows[0] && monthLabel(rows[0].usage.month)}</span>
        </h2>
        <p className="muted">돈은 팀 예산에서 나가요. 한도는 서비스 하나가 팀 예산을 다 쓰지 않게 막아요. 넘으면 그 서비스만 거절해요.</p>
        {services.length === 0 && <p className="muted home-empty">등록된 서비스가 없어요. Prism 키를 발급하면 등록돼요.</p>}
        <Rows items={services} unit="개">
          {(s) => (
            <LimitRow
              key={s.id}
              item={s}
              note={`${s.team} · 비용은 ${s.billed_to === 'user_team' || s.name === EMPLOYEE_SERVICE ? '질문한 직원의 팀' : '운영하는 팀'}`}
              label={`${s.team} ${s.name}`}
              onEdit={can('budget.edit', s.team_id) ? () => setService(s) : undefined}
            />
          )}
        </Rows>
      </section>
      <section className="card budget-alerts">
        <h2>
          직원별 한도 <span className="muted">{rows[0] && monthLabel(rows[0].usage.month)}</span>
        </h2>
        <p className="muted">한 명이 팀 예산을 다 쓰지 않게 막아요. 비용을 ‘질문한 직원의 팀’이 내는 서비스와 직원용 키로 쓴 금액만 세요.</p>
        <div className="filters employee-filters">
          <select aria-label="직원의 팀" value={shownTeam ? employeeTeam : ''} onChange={(event) => setEmployeeTeam(event.target.value)}>
            <option value="">모든 팀</option>
            {rows.map(({ team: t }) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
          {shownTeam && (
            <span className="small muted">
              팀원 기본 한도 {shownTeam.default_user_limit_usd === null ? '없음' : dollars(shownTeam.default_user_limit_usd)}{' '}
              {can('budget.edit', shownTeam.id) && (
                <button aria-label={`${shownTeam.name} 팀원 기본 한도 변경`} onClick={() => setDefaultsOf(shownTeam)}>
                  변경
                </button>
              )}
            </span>
          )}
        </div>
        {shownEmployees.length === 0 && <p className="muted home-empty">팀에 속한 직원이 없어요.</p>}
        <Rows key={employeeTeam} items={shownEmployees} unit="명">
          {(e) => (
            <LimitRow
              key={e.id}
              item={e}
              note={`${e.team} · ${e.employee_no}${e.monthly_limit_usd === null && e.limit_usd !== null ? ' · 팀 기본 한도' : ''}`}
              label={`${e.name} ${e.employee_no}`}
              onEdit={can('budget.edit', e.team_id) ? () => setEmployee(e) : undefined}
            />
          )}
        </Rows>
      </section>
      <section className="card budget-alerts">
        <h2>예산 알림</h2>
        <p className="muted">예산의 80%를 넘으면 남겨요. 같은 달에 같은 예산으로는 한 번만 남겨요.</p>
        {alerts.length === 0 && <p className="muted home-empty">알림이 없어요.</p>}
        <Rows items={alerts} unit="건">
          {(a) => (
            <li key={`${a.team}|${a.created_at}`} className="row provider-row">
              <span>
                {a.team}
                <span className="small muted policy-note">
                  예산 {dollars(a.budget_usd)} 가운데 {dollars(a.used_usd)} 사용
                </span>
              </span>
              <span className="small muted">{timeLabel(a.created_at)}</span>
            </li>
          )}
        </Rows>
      </section>
      {team && (
        <TeamLimitDialog
          team={team}
          aliases={data.aliases}
          onClose={() => {
            setTeam(null)
            loaded.retry()
          }}
        />
      )}
      {service && (
        <ServiceLimitDialog
          service={service}
          onClose={() => {
            setService(null)
            loaded.retry()
          }}
        />
      )}
      {employee && (
        <LimitForm
          title={`${employee.name} 한도`}
          first={employee.monthly_limit_usd}
          empty={employee.monthly_limit_usd === null && employee.limit_usd !== null ? `팀 기본 한도 ${dollars(employee.limit_usd)}` : '따로 정하지 않음'}
          hint={`비워 두면 ${employee.team}의 팀원 기본 한도를 써요. 이번 달에 이미 ${dollars(employee.used_usd)}를 썼어요.`}
          note="저장하면 다음 요청부터 바로 적용돼요. 한도를 다 쓰면 다음 달까지 이 직원의 요청만 거절해요."
          onSave={(limit) => consoleApi.setEmployeeLimit(employee, limit)}
          onClose={() => {
            setEmployee(null)
            loaded.retry()
          }}
        />
      )}
      {org && (
        <LimitForm
          title={`${org.team} 조직 전체 예산`}
          what="월 예산"
          first={org.org_budget_usd}
          empty="예산 없음"
          hint={`비워 두면 팀마다 정한 예산만 확인해요. 아래 조직까지 이번 달에 이미 ${dollars(org.org_used_usd)}를 썼어요.`}
          note="저장하면 다음 요청부터 바로 적용돼요. 예산을 다 쓰면 다음 달까지 아래 팀의 요청을 모두 거절해요."
          onSave={(budget) => consoleApi.setOrgBudget(org.team_id, budget)}
          onClose={() => {
            setOrg(null)
            loaded.retry()
          }}
        />
      )}
      {defaultsOf && (
        <LimitForm
          title={`${defaultsOf.name} 팀원 기본 한도`}
          first={defaultsOf.default_user_limit_usd}
          empty="한도 없음"
          hint="팀원 한 명이 한 달에 쓸 수 있는 금액이에요. 비워 두면 한도가 없어요."
          note="한도를 따로 정한 직원에게는 적용하지 않아요. 저장하면 다음 요청부터 바로 적용돼요."
          onSave={(limit) => consoleApi.setDefaultLimit(defaultsOf.id, limit)}
          onClose={() => {
            setDefaultsOf(null)
            loaded.retry()
          }}
        />
      )}
    </>
  )
}

/** 한도와 이번 달 사용액 한 줄. 조직, 서비스, 직원이 함께 쓴다 */
function LimitRow({ item, note, label, kind = '한도', onEdit }: { item: Limited; note: string; label: string; kind?: '한도' | '예산'; onEdit?: () => void }) {
  const limit = limitOf(item)
  const used = limitPercent(item)
  const step = stepOf(used ?? 0)
  return (
    <li className="team-budget">
      <span>
        <b>{item.name}</b> <Status step={step} />
        <span className="small muted policy-note">{note}</span>
      </span>
      <span>
        <span className="row small">
          <span>
            {dollars(item.used_usd)} {limit !== null && <span className="muted">/ {dollars(limit)}</span>}
          </span>
          <span className={step ? `step-text-${step}` : 'muted'}>{used === null ? `${kind} 없음` : item.used_percent === null ? `${kind} $0` : `${used}%`}</span>
        </span>
        <Meter percent={used} step={step} label={`${label} ${kind} 사용률`} />
      </span>
      {onEdit && (
        <button aria-label={`${label} ${kind} 변경`} onClick={onEdit}>
          변경
        </button>
      )}
    </li>
  )
}

const BUDGET_PATTERN = /^\d{1,7}(\.\d{1,6})?$/

function ServiceLimitDialog({ service, onClose }: { service: Service; onClose: () => void }) {
  const [billedTo, setBilledTo] = useState(service.billed_to)
  return (
    <LimitForm
      title={`${service.name} 한도`}
      first={service.monthly_limit_usd}
      empty="한도 없음"
      hint={`비워 두면 팀 예산만 확인해요. 이번 달에 이미 ${dollars(service.used_usd)}를 썼어요.`}
      note="저장하면 다음 요청부터 바로 적용돼요. 한도를 다 쓰면 다음 달까지 이 서비스의 요청만 거절해요."
      onSave={async (limit) => {
        if (billedTo !== service.billed_to) await consoleApi.setBilling(service, billedTo)
        await consoleApi.setServiceLimit(service, limit)
      }}
      onClose={onClose}
    >
      {isAdmin() && service.name !== EMPLOYEE_SERVICE && (
        <label>
          비용을 낼 팀
          <select value={billedTo} onChange={(event) => setBilledTo(event.target.value as Service['billed_to'])}>
            {Object.entries(PAYER).map(([value, [label]]) => (
              <option key={value} value={value}>
                {value === 'owner_team' ? `${label} (${service.team})` : label}
              </option>
            ))}
          </select>
          <span className="small muted">{PAYER[billedTo][1]}</span>
        </label>
      )}
    </LimitForm>
  )
}

/** 월 한도 하나를 정하는 창. 비워 두면 null을 보낸다 */
function LimitForm({ title, what = '월 한도', first, empty, hint, note, onSave, onClose, children }: { title: string; what?: string; first: string | null; empty: string; hint: string; note: string; onSave: (limit: string | null) => Promise<unknown>; onClose: () => void; children?: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [limit, setLimit] = useState(first === null ? '' : String(Number(first)))
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    if (limit && (!BUDGET_PATTERN.test(limit) || Number(limit) > 1_000_000)) return setError('0부터 1,000,000 사이의 달러로 입력해 주세요')
    void send(async () => {
      await onSave(limit || null)
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="amount-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="amount-title">{title}</h2>
        <label>
          {what} (달러)
          <input autoFocus inputMode="decimal" value={limit} placeholder={empty} onChange={(event) => setLimit(event.target.value.trim())} />
          <span className="small muted">{hint}</span>
        </label>
        {children}
        <p className="small muted">{note}</p>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary" disabled={isSending}>
            저장
          </button>
        </div>
      </form>
    </dialog>
  )
}

function TeamLimitDialog({ team, aliases, onClose }: { team: Team; aliases: Alias[]; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [budget, setBudget] = useState(String(Number(team.monthly_budget_usd)))
  const [onLimit, setOnLimit] = useState(team.on_limit)
  const [alias, setAlias] = useState(team.low_cost_alias ?? '')
  const [requests, setRequests] = useState(String(team.requests_per_minute))
  const [tokens, setTokens] = useState(String(team.tokens_per_minute))
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    if (!BUDGET_PATTERN.test(budget) || Number(budget) > 1_000_000) return setError('월 예산은 0부터 1,000,000 사이의 달러로 입력해 주세요')
    if (onLimit === 'downgrade' && !alias) return setError('전환할 저비용 모델 별칭을 골라 주세요')
    if (![requests, tokens].every((n) => /^[1-9]\d{0,9}$/.test(n) && Number(n) < 2 ** 31)) return setError('분당 한도는 1 이상의 정수로 입력해 주세요')
    void send(async () => {
      await consoleApi.setTeamLimits(team.id, {
        monthly_budget_usd: budget,
        on_limit: onLimit,
        ...(onLimit === 'downgrade' && { low_cost_alias: alias }),
        requests_per_minute: Number(requests),
        tokens_per_minute: Number(tokens),
      })
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="limit-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="limit-title">{team.name} 예산과 한도</h2>
        <label>
          월 예산 (달러)
          <input autoFocus inputMode="decimal" value={budget} onChange={(event) => setBudget(event.target.value.trim())} />
        </label>
        <label>
          예산을 다 쓰면
          <select value={onLimit} onChange={(event) => setOnLimit(event.target.value as Team['on_limit'])}>
            {Object.entries(ON_LIMIT).map(([value, [label]]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <span className="small muted">{ON_LIMIT[onLimit][1]}</span>
        </label>
        {onLimit === 'downgrade' && (
          <label>
            저비용 모델 별칭
            <select value={alias} onChange={(event) => setAlias(event.target.value)}>
              <option value="">선택</option>
              {aliases.map((a) => (
                <option key={a.alias} value={a.alias}>
                  {a.alias} ({a.model})
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="policy-pair">
          <label>
            분당 요청 수
            <input inputMode="numeric" value={requests} onChange={(event) => setRequests(event.target.value.trim())} />
          </label>
          <label>
            분당 토큰 수
            <input inputMode="numeric" value={tokens} onChange={(event) => setTokens(event.target.value.trim())} />
          </label>
        </div>
        <p className="small muted">분당 한도는 팀의 모든 서비스가 함께 써요. 저장하면 다음 요청부터 바로 적용돼요.</p>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary" disabled={isSending}>
            저장
          </button>
        </div>
      </form>
    </dialog>
  )
}
