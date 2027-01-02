import { type ReactNode, useState } from 'react'
import { consoleApi, type DaySum, type NamedSum, type Stats, type Sum } from './consoleApi'
import { ExportButton } from './ExportDialog'
import { type Cell, type FileColumn, type Part, percentCell, periodText, shortDay, usdCell } from './exportFile'
import { addDays, dayLabel, dollars, shortNumber, today } from './format'
import { useLoad, Waiting } from './load'
import { tickStep } from './UsageCards'

export const USAGE_PAGE = '통계/통계총괄'

/** 이번 달 1일 */
const monthStart = () => `${today().slice(0, 7)}-01`
/** 이번 달의 모든 팀 합계. 홈과 통계의 모델 색을 이 순서로 정한다 */
export const loadMonth = () => consoleApi.stats(monthStart(), today())
export const PERIODS: Record<string, () => string> = {
  '이번 달': monthStart,
  '최근 7일': () => addDays(today(), -6),
  '최근 30일': () => addDays(today(), -29),
}
export const count = (value: number) => `${value.toLocaleString('ko-KR')}건`
export const percent = (part: number, all: number) => (all > 0 ? `${((part / all) * 100).toFixed(1)}%` : '-')
export const seconds = (ms: number | null) => (ms === null ? '-' : `${(ms / 1000).toFixed(ms < 100 ? 2 : 1)}초`)
const cost = (s: Sum) => Number(s.cost_usd)
const tokens = (s: Sum) => s.input_tokens + s.output_tokens

/** least는 눈금 한 칸의 가장 작은 값이다 */
const METRICS = {
  cost: { label: '비용', of: cost, show: dollars, tick: dollars, least: 0.0001 },
  requests: { label: '요청 수', of: (s: Sum) => s.requests, show: count, tick: (n: number) => `${shortNumber(n)}건`, least: 1 },
  tokens: { label: '토큰', of: tokens, show: (n: number) => `${shortNumber(n)}개`, tick: shortNumber, least: 1 },
}
type Metric = keyof typeof METRICS

type Model = NamedSum & { name: string }
/** 답한 모델. 요청이 많은 것부터. 모델을 부르기 전에 끝난 요청은 뺀다 */
export const modelsOf = ({ models }: Stats) => models.filter((m): m is Model => m.name !== null).sort((a, b) => b.requests - a.requests)

/** 모델의 색. 이번 달 모든 팀에서 많이 쓴 네 모델에 정해서, 기간이나 팀을 바꿔도 그대로다. 나머지는 회색이다 */
export function colorOf(name: string, month: Stats | null): string {
  const rank = month ? modelsOf(month).findIndex((m) => m.name === name) : -1
  return rank >= 0 && rank < 4 ? `var(--part-${rank + 1})` : 'var(--gray-fill)'
}

/** 통계 > 통계총괄. 요청 기록(request_logs)을 서버가 더한 값이다 */
export function UsagePage() {
  const [period, setPeriod] = useState('이번 달')
  const [teamId, setTeamId] = useState<number>()
  const teams = useLoad(consoleApi.teams)
  const month = useLoad(loadMonth)
  const loaded = useLoad(() => consoleApi.stats(PERIODS[period](), today(), teamId), `${period}|${teamId}`)
  const { data } = loaded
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
        <select aria-label="팀" value={teamId ?? ''} onChange={(event) => setTeamId(Number(event.target.value) || undefined)}>
          <option value="">모든 팀</option>
          {teams.data?.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <ExportButton
          page="통계총괄"
          facts={[
            ['조회 기간', periodText({ start: PERIODS[period](), end: today() })],
            ['팀', teams.data?.find(({ id }) => id === teamId)?.name ?? '모든 팀'],
          ]}
          total={data && data.total.requests > 0 ? undefined : 0}
          hasPeople
          make={() => ({ parts: statsParts(data!, !teamId) })}
        />
      </div>
      {teams.error && <Waiting {...teams} />}
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && data.total.requests === 0 && <p className="card muted home-empty">이 기간에는 요청이 없어요.</p>}
      {data && data.total.requests > 0 && (
        <>
          <Total total={data.total} />
          <div className="usage-two">
            <Daily days={data.days} />
            <TopModel stats={data} month={month.data} period={period} />
          </div>
          <Breakdown stats={data} hasTeams={!teamId} />
        </>
      )}
    </>
  )
}

function Total({ total }: { total: Sum }) {
  return (
    <section className="card gateway-card" aria-label="합계">
      <dl className="gateway-numbers usage-numbers">
        <Figure label="비용" note={`요청 1건에 평균 ${dollars(cost(total) / total.requests)}`}>
          {dollars(total.cost_usd)}
        </Figure>
        <Figure label="요청 수" note={`실패 ${count(total.failed)}, 실패율 ${percent(total.failed, total.requests)}`}>
          {count(total.requests)}
        </Figure>
        <Figure label="토큰" note={`입력 ${shortNumber(total.input_tokens)}, 출력 ${shortNumber(total.output_tokens)}`}>
          {shortNumber(tokens(total))}개
        </Figure>
        <Figure label="평균 응답 시간" note="응답을 완료한 요청 기준">
          {seconds(total.average_latency_ms)}
        </Figure>
      </dl>
      <p className="small muted usage-note">예산이나 한도, 개인정보 때문에 막은 요청은 실패로 세지 않아요.</p>
    </section>
  )
}

export function Figure({ label, note, children }: { label: string; note: string; children: ReactNode }) {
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
function Daily({ days }: { days: DaySum[] }) {
  const [metric, setMetric] = useState<Metric>('cost')
  const { of, show, tick, least } = METRICS[metric]
  const most = Math.max(...days.map(of))
  const step = tickStep(most, least)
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
              {tick(i * step)}
            </span>
          ))}
        </div>
        <ol style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}>
          {days.map((d, i) => (
            <li key={d.day}>
              <button aria-label={`${dayLabel(d.day)} ${show(of(d))}`}>
                <i style={{ height: `${(of(d) / (step * tickCount)) * 100}%` }} />
                <span className="tip small">
                  <span>{dayLabel(d.day)}</span>
                  <b>{show(of(d))}</b>
                </span>
              </button>
              <span className="small muted" aria-hidden>
                {i % gap === 0 ? `${parseInt(d.day.slice(5))}/${parseInt(d.day.slice(8))}` : '\u00a0'}
              </span>
            </li>
          ))}
        </ol>
      </div>
    </section>
  )
}

/** 가장 많이 쓴 모델은 요청 수로 정한다. 비용 1위가 다르면 함께 알려 준다. 대체 모델이 답한 요청은 답한 모델로 센다 */
function TopModel({ stats, month, period }: { stats: Stats; month: Stats | null; period: string }) {
  const models = modelsOf(stats)
  const all = models.reduce((sum, m) => sum + m.requests, 0)
  const allCost = models.reduce((sum, m) => sum + cost(m), 0)
  const costly = [...models].sort((a, b) => cost(b) - cost(a))[0]
  return (
    <section className="card">
      <h2>
        가장 많이 쓴 모델 <span className="muted">{period}</span>
      </h2>
      {models.length === 0 ? (
        <p className="muted home-empty">모델이 답한 요청이 없어요.</p>
      ) : (
        <>
          <p className="usage-top">
            <strong>{models[0].name}</strong>
            <span className="muted">
              요청 {count(models[0].requests)}, 모델을 부른 요청의 {percent(models[0].requests, all)}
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
                  <i style={{ width: `${(m.requests / models[0].requests) * 100}%`, background: colorOf(m.name, month) }} />
                </span>
                <span className="small muted">
                  {count(m.requests)} · {dollars(m.cost_usd)}
                </span>
              </li>
            ))}
          </ol>
          {costly.name !== models[0].name && cost(costly) > 0 && (
            <p className="small muted usage-note">
              비용은 {costly.name}에 가장 많이 썼어요. 전체의 {percent(cost(costly), allCost)}예요.
            </p>
          )}
        </>
      )}
    </section>
  )
}

const GROUPS = {
  팀: { list: 'teams', empty: '' },
  서비스: { list: 'services', empty: '' },
  모델: { list: 'models', empty: '모델 미호출' },
  직원: { list: 'users', empty: '직원 ID 미입력' },
} as const
type Group = keyof typeof GROUPS
const FIRST_ROWS = 10

function Breakdown({ stats, hasTeams }: { stats: Stats; hasTeams: boolean }) {
  const names = (Object.keys(GROUPS) as Group[]).filter((name) => name !== '팀' || hasTeams)
  const [picked, setPicked] = useState<Group>('팀')
  const [isOpen, setIsOpen] = useState(false)
  const group = names.includes(picked) ? picked : names[0]
  const { list, empty } = GROUPS[group]
  const all = stats[list]
  const shown = isOpen ? all : all.slice(0, FIRST_ROWS)
  return (
    <section className="card usage-breakdown">
      <div className="card-head chart-head">
        <h2>상세 사용량</h2>
        <div className="switch" role="group" aria-label="묶는 기준">
          {names.map((name) => (
            <button
              key={name}
              aria-pressed={name === group}
              onClick={() => {
                setPicked(name)
                setIsOpen(false)
              }}
            >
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
          {shown.map((s) => (
            <tr key={`${s.name}|${s.team}`}>
              <th scope="row">
                {s.employee ?? s.name ?? empty}
                {s.team && <span className="small muted policy-note">{group === '직원' ? `${s.employee ? (s.employee_team ?? '팀 없음') : '명단에 없음'} · ${s.team} 예산 사용` : s.team}</span>}
              </th>
              <td data-label="요청 수">{count(s.requests)}</td>
              <td data-label="실패율">{percent(s.failed, s.requests)}</td>
              <td data-label="토큰">{shortNumber(tokens(s))}개</td>
              <td data-label="비용">{dollars(s.cost_usd)}</td>
              <td data-label="비용 비중">{percent(cost(s), cost(stats.total))}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {shown.length < all.length && (
        <button className="more" onClick={() => setIsOpen(true)}>
          {all.length - shown.length}개 더 보기
        </button>
      )}
      {group === '직원' && <p className="small muted usage-note">직원 ID는 서비스가 보낸 값이고, 본인인지 확인한 것은 아니에요. 이름과 소속 팀은 사용자관리에 등록된 정보예요.</p>}
    </section>
  )
}

const SUM_COLUMNS: FileColumn[] = ['요청 수', '실패율', '입력 토큰', '출력 토큰', '비용'].map((name) => ({ name }))
const sumCells = (s: Sum): Cell[] => [s.requests, percentCell(s.failed, s.requests), s.input_tokens, s.output_tokens, usdCell(s.cost_usd)]

/** 내보낼 내용. 화면에서는 하나씩 골라 보는 표와 그래프를 모두 넣는다 */
function statsParts(stats: Stats, hasTeams: boolean): Part[] {
  const { total, days } = stats
  const labels = days.map(({ day }) => shortDay(day))
  const chart = (metric: Metric): Part => {
    const { label, of, tick, least } = METRICS[metric]
    return { type: 'chart', title: `일별 ${label}`, labels, parts: [{ name: label, color: '#2470d8', values: days.map(of) }], show: tick, least }
  }
  const group = (name: Group): Part => {
    const { list, empty } = GROUPS[name]
    const isPeople = name === '직원'
    const names = (s: NamedSum): Cell[] => (isPeople ? [s.employee ?? s.name ?? empty, s.employee ? (s.employee_team ?? '팀 없음') : '명단에 없음', s.team] : name === '서비스' ? [s.name, s.team] : [s.name ?? empty])
    const columns: FileColumn[] = isPeople ? [{ name, isPerson: true }, { name: '부서' }, { name: '비용을 낸 팀' }] : name === '서비스' ? [{ name }, { name: '팀' }] : [{ name }]
    return { type: 'table', title: `${name}별 사용량`, columns: [...columns, ...SUM_COLUMNS, { name: '비용 비중' }], rows: stats[list].map((s) => [...names(s), ...sumCells(s), percentCell(cost(s), cost(total))]) }
  }
  return [
    { type: 'table', title: '합계', columns: [...SUM_COLUMNS, { name: '평균 응답 시간' }], rows: [[...sumCells(total), seconds(total.average_latency_ms)]] },
    chart('cost'),
    chart('requests'),
    { type: 'table', title: '일별 사용량', columns: [{ name: '날짜' }, ...SUM_COLUMNS], rows: days.map((d) => [d.day, ...sumCells(d)]) },
    ...(Object.keys(GROUPS) as Group[]).filter((name) => name !== '팀' || hasTeams).map(group),
  ]
}
