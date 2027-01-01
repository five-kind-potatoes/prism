import { ArrowDown, ArrowUp, ChevronsUpDown } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { consoleApi, type GuardSum, type Judged, type SecurityStats } from './consoleApi'
import { addDays, dayLabel, shortNumber, today } from './format'
import { useLoad, Waiting } from './load'
import { tickStep } from './UsageCards'
import { count, Figure, percent, PERIODS } from './UsagePage'

export const SECURITY_STATS_PAGE = '통계/보안통계'

/** 질문이 이보다 적은 팀은 한 건만 걸려도 비율이 크게 나와서 비율을 보이지 않는다 */
const ENOUGH = 20
const found = (s: { blocked: number; masked: number }) => s.blocked + s.masked

/** 서버가 한 번에 세는 가장 긴 기간(stats.py의 MAX_DAYS) */
const MAX_DAYS = 92
type Range = { start: string; end: string }
const rangeOf = (period: string): Range => ({ start: PERIODS[period](), end: today() })

/** 고른 날짜로 셀 수 없으면 그 이유. 셀 수 있으면 비어 있다 */
function wrongRange({ start, end }: Range): string {
  if (!start || !end) return '시작일과 종료일 입력 필요'
  if (start > end) return '종료일은 시작일 이후로 선택 필요'
  if (end > today()) return '오늘까지만 선택 가능'
  return addDays(start, MAX_DAYS) <= end ? `최대 ${MAX_DAYS}일까지 선택 가능` : ''
}

/** 통계 > 보안통계. 요청 기록과 보안총괄의 판단을 서버가 더한 값이다 */
export function SecurityStatsPage() {
  const [period, setPeriod] = useState('최근 7일') // 보안총괄의 "최근 7일"에서 넘어오면 같은 숫자가 보인다. 날짜를 직접 고르면 비어 있다
  const [picked, setPicked] = useState(() => rangeOf(period)) // 날짜 칸에 보이는 값
  const [range, setRange] = useState(picked) // 통계를 불러온 기간. 날짜를 고치는 동안에는 바꾸지 않는다
  const error = wrongRange(picked)
  const loaded = useLoad(() => consoleApi.securityStats(range.start, range.end), `${range.start}|${range.end}`)
  const { data } = loaded
  function pick(next: Range, name = '') {
    setPeriod(name)
    setPicked(next)
    if (!wrongRange(next)) setRange(next)
  }
  return (
    <>
      <div className="filters">
        <div className="tabs" role="group" aria-label="기간">
          {['최근 7일', '최근 30일', '이번 달'].map((name) => (
            <button key={name} aria-pressed={name === period} onClick={() => pick(rangeOf(name), name)}>
              {name}
            </button>
          ))}
        </div>
        <div className="date-range" role="group" aria-label="기간 직접 선택">
          <input type="date" aria-label="시작일" aria-invalid={error !== ''} max={picked.end || today()} value={picked.start} onChange={(event) => pick({ ...picked, start: event.target.value })} />
          <span aria-hidden>~</span>
          <input type="date" aria-label="종료일" aria-invalid={error !== ''} min={picked.start} max={today()} value={picked.end} onChange={(event) => pick({ ...picked, end: event.target.value })} />
        </div>
      </div>
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && (
        <div className="security-stats">
          <Total stats={data} />
          <Daily days={data.days} />
          <div className="security-tables">
            <Kinds kinds={data.kinds} />
            <Teams teams={data.teams} />
          </div>
        </div>
      )}
    </>
  )
}

/** 앞 기간과의 차이. 예: 12건 · 3건 증가. 앞 기간에 질문이 하나도 없으면 견주지 않는다 */
function change(now: number, before: number, asked: number): string {
  if (asked === 0) return '기록 없음'
  if (now === before) return `${count(before)} · 변동 없음`
  return `${count(before)} · ${count(Math.abs(now - before))} ${now > before ? '증가' : '감소'}`
}

function Total({ stats: { current, previous, days } }: { stats: SecurityStats }) {
  const before = `직전 ${days.length}일`
  return (
    <section className="card gateway-card" aria-label="합계">
      <dl className="gateway-numbers usage-numbers">
        <Figure label="막음" note={`${before} ${change(current.blocked, previous.blocked, previous.requests)}`}>
          {count(current.blocked)}
        </Figure>
        <Figure label="가림" note={`${before} ${change(current.masked, previous.masked, previous.requests)}`}>
          {count(current.masked)}
        </Figure>
        <Figure label="걸린 비율" note={`질문 ${count(current.requests)} · ${before} ${previous.requests ? percent(found(previous), previous.requests) : '기록 없음'}`}>
          {percent(found(current), current.requests)}
        </Figure>
        <Figure label="잘못 막은 비율" note={current.judged ? `판단 ${count(current.judged)} 중 ${count(current.wrong)}` : '판단한 일 없음'}>
          {percent(current.wrong, current.judged)}
        </Figure>
      </dl>
    </section>
  )
}

/** 하루별 막대. 막음을 아래에, 가림을 위에 쌓는다 */
function Daily({ days }: { days: SecurityStats['days'] }) {
  const most = Math.max(...days.map(found))
  const step = tickStep(most, 1)
  const tickCount = Math.max(Math.ceil(most / step), 1)
  const gap = days.length > 14 ? 5 : 1 // 날짜가 많으면 닷새마다 적는다
  const height = (value: number) => ({ height: `${(value / (step * tickCount)) * 100}%` })
  return (
    <section className="card">
      <div className="card-head chart-head">
        <h2>일별 추이</h2>
        <div className="security-legend small muted">
          <span className="blocked">막음</span>
          <span className="masked">가림</span>
        </div>
      </div>
      <div className="chart blue usage-chart security-chart">
        <div className="ticks small muted" aria-hidden>
          {Array.from({ length: tickCount + 1 }, (_, i) => (
            <span key={i} style={{ bottom: `${(i / tickCount) * 100}%` }}>
              {shortNumber(i * step)}건
            </span>
          ))}
        </div>
        <ol style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}>
          {days.map((d, i) => (
            <li key={d.day}>
              <button aria-label={`${dayLabel(d.day)} 막음 ${count(d.blocked)}, 가림 ${count(d.masked)}`}>
                {d.masked > 0 && <i className="masked" style={height(d.masked)} />}
                {d.blocked > 0 && <i className="blocked" style={height(d.blocked)} />}
                <span className="tip small">
                  <span>{dayLabel(d.day)}</span>
                  <b>막음 {count(d.blocked)}</b>
                  <b>가림 {count(d.masked)}</b>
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

/** value는 정렬할 때 견주는 값이다. null은 늘 맨 뒤로 간다 */
type Column<T> = { name: string; value: (row: T) => string | number | null; show: (row: T) => ReactNode }

/** 칸 이름을 눌러 정렬하는 표. 글자는 가나다순부터, 숫자는 큰 것부터 보인다 */
function SortTable<T extends { name: string }>({ rows, columns, first }: { rows: T[]; columns: Column<T>[]; first: string }) {
  const [sort, setSort] = useState({ name: first, isDown: true })
  const { value } = columns.find(({ name }) => name === sort.name)!
  const shown = rows.toSorted((a, b) => {
    const [x, y] = [value(a), value(b)]
    if (x === null || y === null) return Number(x === null) - Number(y === null)
    const order = typeof x === 'number' ? x - Number(y) : x.localeCompare(String(y), 'ko', { numeric: true })
    return sort.isDown ? -order : order
  })
  return (
    <table className="usage-table sort-table">
      <thead>
        <tr className="small muted">
          {columns.map(({ name }, n) => {
            const isSorted = sort.name === name
            const Icon = !isSorted ? ChevronsUpDown : sort.isDown ? ArrowDown : ArrowUp
            return (
              <th key={name} aria-sort={!isSorted ? undefined : sort.isDown ? 'descending' : 'ascending'}>
                <button onClick={() => setSort({ name, isDown: isSorted ? !sort.isDown : n > 0 })}>
                  {name}
                  <Icon size={13} aria-hidden />
                </button>
              </th>
            )
          })}
        </tr>
      </thead>
      <tbody>
        {shown.map((row) => (
          <tr key={row.name}>
            {columns.map(({ name, show }, n) =>
              n === 0 ? (
                <th key={name} scope="row">
                  {show(row)}
                </th>
              ) : (
                <td key={name} data-label={name}>
                  {show(row)}
                </td>
              ),
            )}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

const number = <T,>(name: string, value: (row: T) => number): Column<T> => ({ name, value, show: (row) => value(row).toLocaleString('ko-KR') })
const wrongRate = (k: Judged) => (k.judged ? k.wrong / k.judged : null)
type KindRow = SecurityStats['kinds'][number]
const KIND_COLUMNS: Column<KindRow>[] = [
  { name: '종류', value: (k) => k.name, show: (k) => k.name },
  number('걸림', found),
  number('막음', (k) => k.blocked),
  number('가림', (k) => k.masked),
  number('기록만', (k) => k.logged),
  {
    name: '증감',
    value: (k) => found(k) - k.previous,
    show: (k) => `${found(k) > k.previous ? '+' : ''}${(found(k) - k.previous).toLocaleString('ko-KR')}`,
  },
  { name: '잘못 막음', value: wrongRate, show: (k) => (k.judged ? `${k.wrong}/${k.judged}` : '-') },
]

function Kinds({ kinds }: { kinds: KindRow[] }) {
  return (
    <section className="card">
      <h2>많이 걸린 종류</h2>
      {kinds.length === 0 ? <p className="muted home-empty">걸린 질문 없음</p> : <SortTable rows={kinds} columns={KIND_COLUMNS} first="걸림" />}
    </section>
  )
}

type TeamRow = GuardSum & { name: string; top_kind: string | null }
const TEAM_COLUMNS: Column<TeamRow>[] = [
  { name: '팀', value: (t) => t.name, show: (t) => t.name },
  number('질문', (t) => t.requests),
  number('막음', (t) => t.blocked),
  number('가림', (t) => t.masked),
  {
    name: '걸린 비율',
    value: (t) => (t.requests < ENOUGH ? null : found(t) / t.requests),
    show: (t) => (t.requests < ENOUGH ? '-' : percent(found(t), t.requests)),
  },
  { name: '주요 종류', value: (t) => t.top_kind, show: (t) => t.top_kind ?? '-' },
]

function Teams({ teams }: { teams: TeamRow[] }) {
  return (
    <section className="card">
      <h2>
        팀별 현황 <span className="muted">질문 {ENOUGH}건 미만은 비율 제외</span>
      </h2>
      {teams.length === 0 ? <p className="muted home-empty">질문 없음</p> : <SortTable rows={teams} columns={TEAM_COLUMNS} first="걸린 비율" />}
    </section>
  )
}
