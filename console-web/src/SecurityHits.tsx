import { consoleApi, type GuardHit, type GuardSource, type HitFilter } from './consoleApi'
import { DateRange } from './DateRange'
import { addDays, exactTime, today } from './format'
import { useLoad, Waiting } from './load'
import { pageLink } from './menu'
import { type Column, SortTable } from './SortTable'

/** RecentRequests.tsx가 이 파일을 쓰므로 거기서 가져오지 않고 적는다 */
const REQUEST_PAGE = '감사/AI 사용 기록'
const RESULTS: Record<HitFilter['result'], string> = { found: '막음·가림', blocked: '막음', masked: '가림', logged: '기록만' }
export const SOURCES: Record<GuardSource, string> = { '': '전체', question: '질문', mcp: 'MCP' }
const resultOf = (hit: GuardHit) => (hit.is_blocked ? '막음' : hit.personal_info ? '가림' : '기록만')
/** 예: 카드번호 2, 전화번호 1 */
const listOf = (info: Record<string, number> | null) =>
  Object.entries(info ?? {})
    .map(([kind, n]) => `${kind} ${n}`)
    .join(', ')
const kindsOf = (hit: GuardHit) => [listOf(hit.personal_info), hit.logged_info && `기록만: ${listOf(hit.logged_info)}`].filter(Boolean).join(' · ')

const whereOf = (hit: GuardHit) => hit.tool ?? hit.service

const COLUMNS: Column<GuardHit>[] = [
  { name: '시각', value: (h) => h.at, show: (h) => exactTime(h.at) },
  { name: '구분', value: (h) => SOURCES[h.source], show: (h) => SOURCES[h.source] },
  { name: '직원', value: (h) => h.employee ?? h.user_id, show: (h) => h.employee ?? h.user_id ?? '미입력' },
  { name: '팀', value: (h) => h.team, show: (h) => h.team },
  { name: '서비스·도구', value: whereOf, show: whereOf },
  { name: '처리', value: resultOf, show: (h) => <span className={h.is_blocked ? 'over' : undefined}>{resultOf(h)}</span> },
  { name: '종류', value: kindsOf, show: kindsOf },
]

/** AI 사용 기록을 이 조건으로 거른 주소 */
export const hitsLink = (filter: HitFilter) => `${pageLink(REQUEST_PAGE)}/hits?${new URLSearchParams(filter)}`

/** 탭으로 바로 열 때의 조건. 보안통계를 처음 열었을 때와 같은 기간이다 */
export const firstHitsLink = () => hitsLink({ start: addDays(today(), -6), end: today(), result: 'found', kind: '', team: '', source: '' })

/** 주소에 적힌 조건. 없는 칸은 오늘이나 전체로 본다 */
function readFilter(section: string): HitFilter {
  const params = new URLSearchParams(section.slice('hits?'.length))
  const text = (name: string) => params.get(name) ?? ''
  const [result, source] = [text('result'), text('source')]
  return { start: text('start') || today(), end: text('end') || today(), result: result in RESULTS ? (result as HitFilter['result']) : 'found', kind: text('kind'), team: text('team'), source: source in SOURCES ? (source as GuardSource) : '' }
}

/** AI 사용 기록의 탐지 내역 탭. 보안통계의 숫자를 눌러도 여기로 온다. 조건이 주소에 있어 상세를 보고 돌아와도 그대로다 */
export function HitList({ section }: { section: string }) {
  const filter = readFilter(section)
  const { start, end, result, kind, team, source } = filter
  const loaded = useLoad(() => consoleApi.securityHits(filter), section)
  const stats = useLoad(() => consoleApi.securityStats(start, end, source), `${start}|${end}|${source}`) // 고를 수 있는 종류와 팀
  const { data } = loaded
  const change = (next: Partial<HitFilter>) => location.replace(hitsLink({ ...filter, ...next }))
  const namesOf = (rows: { name: string }[] | undefined, picked: string) => [...new Set([...(rows ?? []).map(({ name }) => name), ...(picked ? [picked] : [])])]
  return (
    <section className="card">
      <div className="request-head">
        <h2>
          탐지 내역 <span className="muted">{data && `${data.total.toLocaleString('ko-KR')}건${data.total > data.hits.length ? ` 중 최근 ${data.hits.length}건` : ''}`}</span>
        </h2>
      </div>
      <div className="hit-filters">
        <DateRange start={start} end={end} onPick={change} />
        <select aria-label="구분" value={source} onChange={(event) => change({ source: event.target.value as GuardSource })}>
          {Object.entries(SOURCES).map(([value, name]) => (
            <option key={value} value={value}>
              {value ? name : '질문·MCP'}
            </option>
          ))}
        </select>
        <select aria-label="처리" value={result} onChange={(event) => change({ result: event.target.value as HitFilter['result'] })}>
          {Object.entries(RESULTS).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
        <select aria-label="종류" value={kind} onChange={(event) => change({ kind: event.target.value })}>
          <option value="">모든 종류</option>
          {namesOf(stats.data?.kinds, kind).map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <select aria-label="직원 소속 팀" value={team} onChange={(event) => change({ team: event.target.value })}>
          <option value="">모든 팀</option>
          {namesOf(stats.data?.teams, team).map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data?.total === 0 && <p className="muted home-empty">탐지 내역 없음</p>}
      {data && data.total > 0 && (
        <div className="hit-list">
          <SortTable
            rows={data.hits}
            columns={COLUMNS}
            first="시각"
            keyOf={(h) => h.id}
            canPick={(h) => h.source === 'question'} // MCP 호출은 상세 화면이 없고 이 줄에 적힌 것이 전부다
            onPick={(h) => {
              location.hash = pageLink(REQUEST_PAGE, h.id)
            }}
          />
        </div>
      )}
    </section>
  )
}
