import { useState } from 'react'
import { consoleApi, type GuardSource, type GuardSum, type HitFilter, type SecurityStats } from './consoleApi'
import { DateRange, type Range } from './DateRange'
import { ExportButton } from './ExportDialog'
import { type Cell, type Part, percentCell, periodText, shortDay } from './exportFile'
import { addDays, dayLabel, shortNumber, today } from './format'
import { useLoad, Waiting } from './load'
import { hitsLink, SOURCES } from './SecurityHits'
import { type Column, sortRows, SortTable, tableOf } from './SortTable'
import { tickStep } from './UsageCards'
import { count, Figure, percent } from './UsagePage'

export const SECURITY_STATS_PAGE = '통계/보안통계'

/** 요청이 이보다 적은 팀은 한 건만 걸려도 비율이 크게 나와서 비율을 보이지 않는다 */
const ENOUGH = 20
const found = (s: { blocked: number; masked: number }) => s.blocked + s.masked

type Open = (filter: Partial<HitFilter>) => void

/** 통계 > 보안통계. 요청 기록과 보안총괄의 판단을 서버가 더한 값이다 */
export function SecurityStatsPage() {
  const [range, setRange] = useState<Range>(() => ({ start: addDays(today(), -6), end: today() })) // 보안총괄의 "최근 7일"에서 넘어오면 같은 숫자가 보인다
  const [source, setSource] = useState<GuardSource>('')
  const loaded = useLoad(() => consoleApi.securityStats(range.start, range.end, source), `${range.start}|${range.end}|${source}`)
  const { data } = loaded
  const open: Open = (filter) => {
    location.hash = hitsLink({ ...range, result: 'found', kind: '', team: '', source, ...filter })
  }
  return (
    <>
      <div className="filters">
        <DateRange {...range} onPick={setRange} />
        <div className="switch" role="group" aria-label="구분">
          {(Object.keys(SOURCES) as GuardSource[]).map((key) => (
            <button key={key} aria-pressed={source === key} onClick={() => setSource(key)}>
              {SOURCES[key]}
            </button>
          ))}
        </div>
        <ExportButton page="보안통계" facts={[['조회 기간', periodText(range)], ['구분', source && SOURCES[source]]]} total={data ? undefined : 0} hasPeople={false} make={() => ({ parts: statsParts(data!) })} />
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && (
        <div className="security-stats">
          <Total stats={data} onOpen={open} />
          <Daily days={data.days} onOpen={open} />
          <div className="security-tables">
            <Kinds kinds={data.kinds} onOpen={open} />
            <Teams teams={data.teams} onOpen={open} />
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

function Total({ stats: { current, previous, days }, onOpen }: { stats: SecurityStats; onOpen: Open }) {
  const before = `직전 ${days.length}일`
  return (
    <section className="card gateway-card" aria-label="합계">
      <dl className="gateway-numbers usage-numbers">
        <Figure label="막음" note={`${before} ${change(current.blocked, previous.blocked, previous.requests)}`}>
          <button className="link" title="AI 사용 기록 보기" onClick={() => onOpen({ result: 'blocked' })}>
            {count(current.blocked)}
          </button>
        </Figure>
        <Figure label="가림" note={`${before} ${change(current.masked, previous.masked, previous.requests)}`}>
          <button className="link" title="AI 사용 기록 보기" onClick={() => onOpen({ result: 'masked' })}>
            {count(current.masked)}
          </button>
        </Figure>
        <Figure label="탐지 비율" note={`요청 ${count(current.requests)} · ${before} ${previous.requests ? percent(found(previous), previous.requests) : '기록 없음'}`}>
          <button className="link" title="AI 사용 기록 보기" onClick={() => onOpen({})}>
            {percent(found(current), current.requests)}
          </button>
        </Figure>
      </dl>
    </section>
  )
}

type Day = SecurityStats['days'][number]
const share = (part: number, { requests }: Day) => (requests ? (part / requests) * 100 : 0)
/** least는 눈금 한 칸의 가장 작은 값이다 */
const VIEWS = {
  all: { label: '전체 대비', of: (part: number) => part, tick: (n: number) => `${shortNumber(n)}건`, least: 1 },
  rate: { label: '비율', of: share, tick: (n: number) => `${n}%`, least: 1 },
}
type View = keyof typeof VIEWS

/** 하루별 막대. 아래부터 막음, 가림, 그 외 요청을 쌓아 그날 전체에서 얼마나 걸렸는지 보인다. 비율은 걸린 것만 크게 본다 */
function Daily({ days, onOpen }: { days: Day[]; onOpen: Open }) {
  const [view, setView] = useState<View>('all')
  const { of, tick, least } = VIEWS[view]
  const most = Math.max(...days.map((d) => of(view === 'all' ? d.requests : found(d), d)))
  const step = tickStep(most, least)
  const tickCount = Math.max(Math.ceil(most / step), 1)
  const isLong = days.length > 14
  const gap = isLong ? 5 : 1 // 날짜가 많으면 닷새마다 적는다
  return (
    <section className="card">
      <div className="card-head chart-head">
        <h2>일별 추이</h2>
        <div className="security-legend small muted">
          <span className="blocked">막음</span>
          <span className="masked">가림</span>
          {view === 'all' && <span className="rest">그 외 요청</span>}
        </div>
        <div className="switch" role="group" aria-label="보는 방법">
          {Object.entries(VIEWS).map(([key, { label }]) => (
            <button key={key} aria-pressed={view === key} onClick={() => setView(key as View)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="chart blue usage-chart security-chart">
        <div className="ticks small muted" aria-hidden>
          {Array.from({ length: tickCount + 1 }, (_, i) => (
            <span key={i} style={{ bottom: `${(i / tickCount) * 100}%` }}>
              {tick(i * step)}
            </span>
          ))}
        </div>
        <ol style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}>
          {days.map((d, i) => {
            const parts = { rest: view === 'all' ? d.requests - found(d) : 0, masked: d.masked, blocked: d.blocked }
            const rate = percent(found(d), d.requests)
            return (
              <li key={d.day}>
                <button onClick={() => onOpen({ start: d.day, end: d.day })} aria-label={`${dayLabel(d.day)} 요청 ${count(d.requests)}, 막음 ${count(d.blocked)}, 가림 ${count(d.masked)}, 탐지 비율 ${rate}`}>
                  {!isLong && d.requests > 0 && <span className="small bar-rate">{rate}</span>}
                  {Object.entries(parts).map(([name, part]) => part > 0 && <i key={name} className={name} style={{ height: `${(of(part, d) / (step * tickCount)) * 100}%` }} />)}
                  <span className="tip small">
                    <span>{dayLabel(d.day)}</span>
                    <span>요청 {count(d.requests)}</span>
                    <b>
                      막음 {count(d.blocked)} · {percent(d.blocked, d.requests)}
                    </b>
                    <b>
                      가림 {count(d.masked)} · {percent(d.masked, d.requests)}
                    </b>
                  </span>
                </button>
                <span className="small muted" aria-hidden>
                  {i % gap === 0 ? `${parseInt(d.day.slice(5))}/${parseInt(d.day.slice(8))}` : '\u00a0'}
                </span>
              </li>
            )
          })}
        </ol>
      </div>
    </section>
  )
}

const number = <T,>(name: string, value: (row: T) => number): Column<T> => ({ name, value, show: (row) => value(row).toLocaleString('ko-KR') })
type KindRow = SecurityStats['kinds'][number]
const KIND_COLUMNS: Column<KindRow>[] = [
  {
    name: '종류',
    value: (k) => k.name,
    file: (k) => (k.is_checked ? k.name : `${k.name} (미검사)`),
    show: (k) => (
      <>
        {k.name} {!k.is_checked && <span className="small muted">미검사</span>}
      </>
    ),
  },
  number('탐지', found),
  number('막음', (k) => k.blocked),
  number('가림', (k) => k.masked),
  number('기록만', (k) => k.logged),
  {
    name: '증감',
    value: (k) => found(k) - k.previous,
    show: (k) => `${found(k) > k.previous ? '+' : ''}${(found(k) - k.previous).toLocaleString('ko-KR')}`,
  },
]

function Kinds({ kinds, onOpen }: { kinds: KindRow[]; onOpen: Open }) {
  return (
    <section className="card">
      <h2>민감정보 종류별 탐지 현황</h2>
      <div className="security-scroll" tabIndex={0} role="group" aria-label="종류 목록">
        <SortTable rows={kinds} columns={KIND_COLUMNS} first="탐지" keyOf={(k) => k.name} onPick={(k) => onOpen({ kind: k.name, result: found(k) === 0 && k.logged > 0 ? 'logged' : 'found' })} />
      </div>
    </section>
  )
}

type TeamRow = GuardSum & { name: string; top_kind: string | null }
const TEAM_COLUMNS: Column<TeamRow>[] = [
  { name: '팀', value: (t) => t.name, show: (t) => t.name },
  number('요청', (t) => t.requests),
  number('막음', (t) => t.blocked),
  number('가림', (t) => t.masked),
  {
    name: '탐지 비율',
    value: (t) => (t.requests < ENOUGH ? null : found(t) / t.requests),
    file: (t) => (t.requests < ENOUGH ? null : percentCell(found(t), t.requests)),
    show: (t) => (t.requests < ENOUGH ? '-' : percent(found(t), t.requests)),
  },
  { name: '주요 종류', value: (t) => t.top_kind, show: (t) => t.top_kind ?? '-' },
]

function Teams({ teams, onOpen }: { teams: TeamRow[]; onOpen: Open }) {
  return (
    <section className="card">
      <h2>
        팀별 민감정보 탐지 현황 <span className="muted">요청 {ENOUGH}건 미만은 비율 제외</span>
      </h2>
      <div className="security-scroll" tabIndex={0} role="group" aria-label="팀 목록">
        {teams.length === 0 ? <p className="muted home-empty">요청 없음</p> : <SortTable rows={teams} columns={TEAM_COLUMNS} first="탐지 비율" keyOf={(t) => t.name} onPick={(t) => onOpen({ team: t.name })} />}
      </div>
    </section>
  )
}

const DAY_COLUMNS: Column<Day>[] = [
  { name: '날짜', value: (d) => d.day, show: (d) => d.day },
  number('요청', (d) => d.requests),
  number('막음', (d) => d.blocked),
  number('가림', (d) => d.masked),
  { name: '탐지 비율', value: (d) => share(found(d), d), file: (d) => percentCell(found(d), d.requests), show: (d) => percent(found(d), d.requests) },
]

/** 내보낼 내용. 화면의 카드와 같은 순서이고, 막대그래프 아래에 그 숫자를 표로 붙인다 */
function statsParts({ current, previous, days, kinds, teams }: SecurityStats): Part[] {
  const sums: [string, (sum: GuardSum) => Cell][] = [
    ['요청', (sum) => sum.requests],
    ['막음', (sum) => sum.blocked],
    ['가림', (sum) => sum.masked],
    ['탐지 비율', (sum) => percentCell(found(sum), sum.requests)],
  ]
  return [
    { type: 'table', title: '합계', columns: [{ name: '구분' }, { name: '조회 기간' }, { name: `직전 ${days.length}일` }], rows: sums.map(([name, of]) => [name, of(current), of(previous)]) },
    {
      type: 'chart',
      title: '일별 추이',
      labels: days.map(({ day }) => shortDay(day)),
      parts: [
        { name: '막음', color: '#b93a2f', values: days.map((d) => d.blocked) },
        { name: '가림', color: '#2470d8', values: days.map((d) => d.masked) },
        { name: '그 외 요청', color: '#b9c0cc', values: days.map((d) => d.requests - found(d)) },
      ],
      show: VIEWS.all.tick,
      least: 1,
    },
    tableOf('일별 현황', DAY_COLUMNS, days),
    tableOf('민감정보 종류별 탐지 현황', KIND_COLUMNS, sortRows(kinds, KIND_COLUMNS, { name: '탐지', isDown: true })),
    tableOf(`팀별 민감정보 탐지 현황 (${ENOUGH}건 미만 비율 제외)`, TEAM_COLUMNS, sortRows(teams, TEAM_COLUMNS, { name: '탐지 비율', isDown: true })),
  ]
}
