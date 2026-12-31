import { type FormEvent, useEffect, useRef, useState } from 'react'
import { type Alias, consoleApi, type Service, type Team, type TeamUsage } from './consoleApi'
import { dollars, monthLabel, shortNumber, timeLabel } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can } from './login'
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
  const [teams, usage, services, aliases, alerts] = await Promise.all([consoleApi.teams(), consoleApi.usage(), consoleApi.services(), consoleApi.aliases(), consoleApi.budgetAlerts()])
  const rows = byPercent(usage).flatMap((u) => {
    const team = teams.find(({ id }) => id === u.team_id) // 두 응답 사이에 등록된 팀은 다음에 읽을 때 나온다
    return team ? [{ team, usage: u }] : []
  })
  return { rows, services: byLimit(services), aliases, alerts }
}

/** 한도가 0이면 비율이 없다. 다 쓴 것으로 본다. 한도가 없으면 null이다 */
const limitPercent = (s: Service) => (s.monthly_limit_usd === null ? null : (s.used_percent ?? 100))
/** 한도에 가까운 서비스부터. 한도가 없는 서비스는 많이 쓴 것부터 뒤에 둔다 */
const byLimit = (services: Service[]) => [...services].sort((a, b) => (limitPercent(b) ?? -1) - (limitPercent(a) ?? -1) || Number(b.used_usd) - Number(a.used_usd))

/** 팀마다 이번 달 예산을, 서비스마다 한도를 정한다. 바꾸면 다음 요청부터 바로 적용된다 */
export function BudgetPage() {
  const loaded = useLoad(load)
  const { data } = loaded
  const [team, setTeam] = useState<Team | null>(null)
  const [service, setService] = useState<Service | null>(null)
  if (!data) return <Waiting {...loaded} />
  const { rows, services, alerts } = data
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
      <section className="card budget-alerts">
        <h2>
          서비스별 한도 <span className="muted">{rows[0] && monthLabel(rows[0].usage.month)}</span>
        </h2>
        <p className="muted">돈은 팀 예산에서 나가요. 한도는 서비스 하나가 팀 예산을 다 쓰지 않게 막아요. 넘으면 그 서비스만 거절해요.</p>
        {services.length === 0 && <p className="muted home-empty">등록된 서비스가 없어요. Prism 키를 발급하면 등록돼요.</p>}
        <Rows items={services} unit="개">
          {(s) => {
            const used = limitPercent(s)
            const step = stepOf(used ?? 0)
            return (
              <li key={s.id} className="team-budget">
                <span>
                  <b>{s.name}</b> <Status step={step} />
                  <span className="small muted policy-note">{s.team}</span>
                </span>
                <span>
                  <span className="row small">
                    <span>
                      {dollars(s.used_usd)} {s.monthly_limit_usd !== null && <span className="muted">/ {dollars(s.monthly_limit_usd)}</span>}
                    </span>
                    <span className={step ? `step-text-${step}` : 'muted'}>{used === null ? '한도 없음' : s.used_percent === null ? '한도 $0' : `${used}%`}</span>
                  </span>
                  <Meter percent={used} step={step} label={`${s.name} 한도 사용률`} />
                </span>
                {can('budget.edit', s.team_id) && (
                  <button aria-label={`${s.team} ${s.name} 한도 변경`} onClick={() => setService(s)}>
                    변경
                  </button>
                )}
              </li>
            )
          }}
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
    </>
  )
}

const BUDGET_PATTERN = /^\d{1,7}(\.\d{1,6})?$/

function ServiceLimitDialog({ service, onClose }: { service: Service; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [limit, setLimit] = useState(service.monthly_limit_usd === null ? '' : String(Number(service.monthly_limit_usd)))
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    if (limit && (!BUDGET_PATTERN.test(limit) || Number(limit) > 1_000_000)) return setError('월 한도는 0부터 1,000,000 사이의 달러로 입력해 주세요')
    void send(async () => {
      await consoleApi.setServiceLimit(service, limit || null)
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="service-limit-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="service-limit-title">{service.name} 한도</h2>
        <label>
          월 한도 (달러)
          <input autoFocus inputMode="decimal" value={limit} placeholder="한도 없음" onChange={(event) => setLimit(event.target.value.trim())} />
          <span className="small muted">비워 두면 {service.team}의 예산만 확인해요. 이번 달에 이미 {dollars(service.used_usd)}를 썼어요.</span>
        </label>
        <p className="small muted">저장하면 다음 요청부터 바로 적용돼요. 한도를 다 쓰면 다음 달까지 이 서비스의 요청만 거절해요.</p>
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
