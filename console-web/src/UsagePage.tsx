import { type ReactNode, useMemo, useState } from 'react'
import { teamOf } from './aiExample'
import { type HomeBudget, homeApi } from './api'
import { addDays, dayLabel, shortNumber, today, won } from './format'
import { useLoad, Waiting } from './load'
import { TEAMS } from './policyExample'
import type { Login } from './tempLogin'
import { tickStep } from './UsageCards'
import { PRICES, type UsageRow, usageRows } from './usageExample'

export const USAGE_PAGE = '통계/통계총괄'

/** 이번 달 1일 */
export const MONTH = () => `${today().slice(0, 7)}-01`
const PERIODS: Record<string, () => string> = {
  '이번 달': MONTH,
  '최근 7일': () => addDays(today(), -6),
  '최근 30일': () => addDays(today(), -29),
}
export const count = (value: number) => `${Math.round(value).toLocaleString('ko-KR')}건`
const money = (value: number) => won(Math.round(value))
export const percent = (part: number, all: number) => (all > 0 ? `${((part / all) * 100).toFixed(1)}%` : '-')

const METRICS = {
  krw: { label: '비용', of: (r: UsageRow) => r.krw, show: money, unit: '원' },
  requests: { label: '요청 수', of: (r: UsageRow) => r.requests, show: count, unit: '건' },
  tokens: { label: '토큰', of: (r: UsageRow) => r.input + r.output, show: (value: number) => `${shortNumber(Math.round(value))}개`, unit: '' },
}
type Metric = keyof typeof METRICS

const GROUPS: Record<string, (r: UsageRow) => string> = {
  팀: (r) => r.team,
  서비스: (r) => `${r.service}|${r.team}`,
  모델: (r) => r.model,
  직원: (r) => (r.user ? `${r.user}|${r.team}` : '직원 ID 미입력'),
}

type Sum = { name: string; note?: string; requests: number; failed: number; input: number; output: number; krw: number; latencyMs: number }
export function sumBy(rows: UsageRow[], nameOf: (r: UsageRow) => string): Sum[] {
  const sums = new Map<string, Sum>()
  for (const r of rows) {
    const key = nameOf(r)
    const [name, note] = key.split('|')
    const sum = sums.get(key) ?? { name, note, requests: 0, failed: 0, input: 0, output: 0, krw: 0, latencyMs: 0 }
    for (const field of ['requests', 'failed', 'input', 'output', 'krw', 'latencyMs'] as const) sum[field] += r[field]
    sums.set(key, sum)
  }
  return [...sums.values()]
}

/** 예산 화면과 비용이 맞는 사용량 */
export const usageOf = ({ total, organizations }: HomeBudget) => usageRows(Object.fromEntries([total, ...organizations].map((o) => [o.name, o.used_krw])))

/** 모델마다 더한 사용량. 요청이 많은 것부터 */
export const modelsOf = (rows: UsageRow[]) => sumBy(rows, GROUPS.모델).sort((a, b) => b.requests - a.requests)

/** 모델의 색. 순위나 거르기가 바뀌어도 그대로다. 네 가지를 넘으면 회색이다 */
const COLORED = Object.keys(PRICES).sort()
export const colorOf = (model: string) => (COLORED.indexOf(model) in [0, 1, 2, 3] ? `var(--part-${COLORED.indexOf(model) + 1})` : 'var(--gray-fill)')

/** 통계 > 통계총괄. MVP의 request_logs로 셀 수 있는 값만 보여준다 */
export function UsagePage({ login }: { login: Login }) {
  const { data, ...waiting } = useLoad(homeApi(login.id).budget, login.id)
  const all = useMemo(() => data && usageOf(data), [data])
  const ownTeam = teamOf(login)
  const [period, setPeriod] = useState('이번 달')
  const [team, setTeam] = useState(ownTeam ?? '')
  if (!all) return <Waiting {...waiting} />

  const start = PERIODS[period]()
  const rows = all.filter((r) => r.day >= start && (!team || r.team === team))
  const total = sumBy(rows, () => '전체')[0]
  return (
    <>
      <div className="filters">
        <div className="tabs" role="group" aria-label="기간">
          {Object.keys(PERIODS).map((name) => (
            <button key={name} aria-pressed={name === period} onClick={() => setPeriod(name)}>
              {name}
            </button>
          ))}
        </div>
        {!ownTeam && (
          <select aria-label="팀" value={team} onChange={(event) => setTeam(event.target.value)}>
            <option value="">모든 팀</option>
            {TEAMS.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        )}
      </div>
      <section className="card gateway-card" aria-label="합계">
        <dl className="gateway-numbers usage-numbers">
          <Number label="비용" note={`요청 1건에 평균 ${money(total.krw / total.requests)}`}>{money(total.krw)}</Number>
          <Number label="요청 수" note={`실패 ${count(total.failed)}, 실패율 ${percent(total.failed, total.requests)}`}>{count(total.requests)}</Number>
          <Number label="토큰" note={`입력 ${shortNumber(Math.round(total.input))}, 출력 ${shortNumber(Math.round(total.output))}`}>{shortNumber(Math.round(total.input + total.output))}개</Number>
          <Number label="평균 응답 시간" note="응답을 완료한 요청 기준">{(total.latencyMs / (total.requests - total.failed) / 1000).toFixed(1)}초</Number>
        </dl>
      </section>
      <div className="usage-two">
        <Daily rows={rows} />
        <TopModel rows={rows} period={period} />
      </div>
      <Breakdown rows={rows} total={total} hasTeams={!team} hasEmployees={!ownTeam} />
    </>
  )
}

function Number({ label, note, children }: { label: string; note: string; children: ReactNode }) {
  return (
    <div>
      <dt className="muted">{label}</dt>
      <dd>
        <strong>{children}</strong>
        <span className="small muted">{note}</span>
      </dd>
    </div>
  )
}

/** 하루별 막대. 막대에 올리거나 초점을 두면 정확한 값이 나온다 */
function Daily({ rows }: { rows: UsageRow[] }) {
  const [metric, setMetric] = useState<Metric>('krw')
  const { of, show, unit } = METRICS[metric]
  const days = [...new Set(rows.map((r) => r.day))].map((day) => ({ day, value: rows.reduce((sum, r) => sum + (r.day === day ? of(r) : 0), 0) }))
  const most = Math.max(...days.map(({ value }) => value))
  const step = tickStep(most)
  const tickCount = Math.max(Math.ceil(most / step), 1)
  const gap = days.length > 14 ? 5 : 1 // 날짜가 많으면 닷새마다 적는다
  return (
    <section className="card">
      <div className="card-head chart-head">
        <h2>일별 사용량</h2>
        <div className="switch" role="group" aria-label="보여줄 숫자">
          {Object.entries(METRICS).map(([key, { label }]) => (
            <button key={key} aria-pressed={metric === key} onClick={() => setMetric(key as Metric)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="chart blue usage-chart">
        <div className="ticks small muted" aria-hidden>
          {Array.from({ length: tickCount + 1 }, (_, i) => (
            <span key={i} style={{ bottom: `${(i / tickCount) * 100}%` }}>
              {shortNumber(i * step)}
              {unit}
            </span>
          ))}
        </div>
        <ol style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}>
          {days.map(({ day, value }, i) => (
            <li key={day}>
              <button aria-label={`${dayLabel(day)} ${show(value)}`}>
                <i style={{ height: `${(value / (step * tickCount)) * 100}%` }} />
                <span className="tip small">
                  <span>{dayLabel(day)}</span>
                  <b>{show(value)}</b>
                </span>
              </button>
              <span className="small muted" aria-hidden>
                {i % gap === 0 ? `${parseInt(day.slice(5))}/${parseInt(day.slice(8))}` : '\u00a0'}
              </span>
            </li>
          ))}
        </ol>
      </div>
    </section>
  )
}

/** 가장 많이 쓴 모델은 요청 수로 정한다. 비용 1위가 다르면 함께 알려 준다. 예비 모델이 답한 요청은 답한 모델로 센다 */
function TopModel({ rows, period }: { rows: UsageRow[]; period: string }) {
  const models = modelsOf(rows)
  const all = models.reduce((sum, m) => sum + m.requests, 0)
  const costly = [...models].sort((a, b) => b.krw - a.krw)[0]
  const cost = models.reduce((sum, m) => sum + m.krw, 0)
  return (
    <section className="card">
      <h2>
        가장 많이 쓴 모델 <span className="muted">{period}</span>
      </h2>
      <p className="usage-top">
        <strong>{models[0].name}</strong>
        <span className="muted">
          요청 {count(models[0].requests)}, 전체의 {percent(models[0].requests, all)}
        </span>
      </p>
      <ol className="usage-models">
        {models.map((m) => (
          <li key={m.name}>
            <span className="row">
              <span>{m.name}</span>
              <span className="muted">{percent(m.requests, all)}</span>
            </span>
            <span className="usage-bar" aria-hidden>
              <i style={{ width: `${(m.requests / models[0].requests) * 100}%`, background: colorOf(m.name) }} />
            </span>
            <span className="small muted">
              {count(m.requests)} · {money(m.krw)}
            </span>
          </li>
        ))}
      </ol>
      {costly.name !== models[0].name && (
        <p className="small muted usage-note">
          비용은 {costly.name}에 가장 많이 썼어요. 전체의 {percent(costly.krw, cost)}예요.
        </p>
      )}
    </section>
  )
}

/** 직원별 사용량은 관리자만 본다(MVP 피드백 정리). 팀장에게 보여줄지는 정해지지 않았다 */
function Breakdown({ rows, total, hasTeams, hasEmployees }: { rows: UsageRow[]; total: Sum; hasTeams: boolean; hasEmployees: boolean }) {
  const names = Object.keys(GROUPS).filter((name) => (name === '팀' ? hasTeams : name !== '직원' || hasEmployees))
  const [picked, setPicked] = useState('팀')
  const group = names.includes(picked) ? picked : names[0]
  const sums = sumBy(rows, GROUPS[group]).sort((a, b) => b.krw - a.krw)
  return (
    <section className="card usage-breakdown">
      <div className="card-head chart-head">
        <h2>상세 사용량</h2>
        <div className="switch" role="group" aria-label="묶는 기준">
          {names.map((name) => (
            <button key={name} aria-pressed={name === group} onClick={() => setPicked(name)}>
              {name}별
            </button>
          ))}
        </div>
      </div>
      <table className="usage-table">
        <thead>
          <tr className="small muted">
            <th>{group}</th>
            <th>요청 수</th>
            <th>실패율</th>
            <th>토큰</th>
            <th>비용</th>
            <th>비용 비중</th>
          </tr>
        </thead>
        <tbody>
          {sums.map((s) => (
            <tr key={`${s.name}|${s.note}`}>
              <th scope="row">
                {s.name}
                {s.note && <span className="small muted policy-note">{s.note}</span>}
              </th>
              <td data-label="요청 수">{count(s.requests)}</td>
              <td data-label="실패율">{percent(s.failed, s.requests)}</td>
              <td data-label="토큰">{shortNumber(Math.round(s.input + s.output))}개</td>
              <td data-label="비용">{money(s.krw)}</td>
              <td data-label="비용 비중">{percent(s.krw, total.krw)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {group === '직원' && <p className="small muted usage-note">직원 ID는 서비스가 요청에 넣어 보낸 경우에만 기록돼요.</p>}
    </section>
  )
}
