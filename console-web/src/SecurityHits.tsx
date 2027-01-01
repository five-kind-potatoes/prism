import { useState } from 'react'
import { consoleApi, type GuardHit, type GuardSource, type HitFilter } from './consoleApi'
import { MAX_ROWS } from './exportFile'
import { ExportButton, filterFacts } from './ExportDialog'
import { today } from './format'
import { useLoad, Waiting } from './load'
import { pageLink } from './menu'
import { personColumn, State, teamColumn, timeColumn } from './RecordCells'
import { Choice, RecordFilters, useRowsThatFit } from './RecordFilters'
import { type Column, type Sort, sortRows, SortTable, tableOf } from './SortTable'
import { TeamButton } from './TeamPicker'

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
  { name: '구분', size: 'c-kind', value: (h) => SOURCES[h.source], show: (h) => SOURCES[h.source] },
  personColumn((h) => h.employee ?? h.user_id),
  teamColumn((h) => h.team),
  { name: '서비스·도구', size: 'c-where', value: whereOf, show: (h) => <b className="two-lines">{whereOf(h)}</b> },
  { name: '종류', value: kindsOf, show: (h) => <span className="two-lines">{kindsOf(h)}</span> },
  { name: '결과', size: 'c-result', value: resultOf, show: (h) => <State tone={h.is_blocked ? 'bad' : h.personal_info ? 'masked' : 'plain'}>{resultOf(h)}</State> },
  timeColumn((h) => h.at),
]
/** 서버가 한 번에 셀 수 있는 날짜 수. stats.py의 MAX_DAYS와 같아야 한다 */
const MAX_DAYS = 92

/** AI 사용 기록을 이 조건으로 거른 주소 */
export const hitsLink = (filter: HitFilter, query = '') => `${pageLink(REQUEST_PAGE)}/hits?${new URLSearchParams(query ? { ...filter, query } : filter)}`

/** 주소에 적힌 조건. 없는 칸은 오늘이나 전체로 본다 */
function readFilter(section: string): HitFilter {
  const params = new URLSearchParams(section.slice('hits?'.length))
  const text = (name: string) => params.get(name) ?? ''
  const [result, source] = [text('result'), text('source')]
  return { start: text('start') || today(), end: text('end') || today(), result: result in RESULTS ? (result as HitFilter['result']) : 'found', kind: text('kind'), team: text('team'), source: source in SOURCES ? (source as GuardSource) : '' }
}

/** 보안통계와 보안총괄의 숫자를 누르면 나오는 탐지 내역. 조건이 주소에 있어 상세를 보고 돌아와도 그대로다 */
export function HitList({ section }: { section: string }) {
  const filter = readFilter(section)
  const { start, end, result, kind, team, source } = filter
  const [query, setQuery] = useState(() => new URLSearchParams(section.slice('hits?'.length)).get('query') ?? '')
  const sorting = useState<Sort | null>({ name: '시각', isDown: true })
  const [rowCount, listRef] = useRowsThatFit()
  const search = JSON.stringify(filter)
  const loaded = useLoad(() => consoleApi.securityHits(filter), search)
  const stats = useLoad(() => consoleApi.securityStats(start, end, source), `${start}|${end}|${source}`) // 고를 수 있는 종류
  const { data } = loaded
  const word = query.trim().toLowerCase()
  const matches = (h: GuardHit) => [h.employee ?? '', h.user_id ?? '', h.service, h.tool ?? '', h.team, resultOf(h), kindsOf(h)].some((text) => text.toLowerCase().includes(word))
  const shown = data?.hits.filter(matches)
  const change = (next: Partial<HitFilter>) => location.replace(hitsLink({ ...filter, ...next }, query))
  const picked = team ? { name: team.split('\n')[0], names: team.split('\n') } : null
  const kinds = [...new Set([...(stats.data?.kinds ?? []).map(({ name }) => name), ...(kind ? [kind] : [])])]
  return (
    <section className="card">
      <h2 className="hidden-text">탐지 내역</h2>
      <RecordFilters
        name="탐지 내역"
        hint="직원, 서비스, 도구, 종류"
        query={query}
        onQuery={(next) => {
          setQuery(next)
          location.replace(hitsLink(filter, next))
        }}
        period={{ start, end }}
        onPeriod={change}
        maxDays={MAX_DAYS}
        action={
          <ExportButton
            page="탐지 내역"
            facts={filterFacts({ start, end }, picked, ['구분', source && SOURCES[source]], ['결과', RESULTS[result]], ['종류', kind], ['검색', query.trim()])}
            total={!shown ? 0 : word ? shown.length : data!.total}
            hasPeople
            make={async (limit) => {
              // 화면에는 최근 것만 있어서, 더 있으면 다시 받는다
              const hits = data!.total > data!.hits.length ? (await consoleApi.securityHits(filter, MAX_ROWS)).hits : data!.hits
              return { parts: [tableOf('탐지 내역', COLUMNS, sortRows(hits.filter(matches), COLUMNS, sorting[0]).slice(0, limit))] }
            }}
          />
        }
      >
        <TeamButton picked={picked} onPick={(next) => change({ team: next?.names.join('\n') ?? '' })} />
        <Choice name="구분" value={source && SOURCES[source]} options={[SOURCES.question, SOURCES.mcp]} onPick={(next) => change({ source: next === SOURCES.mcp ? 'mcp' : next ? 'question' : '' })} />
        <select aria-label="결과" value={result} onChange={(event) => change({ result: event.target.value as HitFilter['result'] })}>
          {Object.entries(RESULTS).map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
        <Choice name="종류" value={kind} options={kinds} onPick={(next) => change({ kind: next })} />
      </RecordFilters>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && data.total > data.hits.length && <p className="small muted">최근 {data.hits.length.toLocaleString('ko-KR')}건만 표시</p>}
      <div ref={listRef} className="action-list by-hit">
        {shown && shown.length > 0 && (
          <SortTable
            search={`${search}|${word}`}
            rows={shown}
            columns={COLUMNS}
            sorting={sorting}
            pageSize={rowCount}
            keyOf={(h) => h.id}
            canPick={(h) => h.source === 'question'} // MCP 호출은 상세 화면이 없고 이 줄에 적힌 것이 전부다
            onPick={(h) => {
              location.hash = pageLink(REQUEST_PAGE, h.id)
            }}
          />
        )}
        {shown?.length === 0 && <p className="muted home-empty">탐지 내역 없음</p>}
      </div>
    </section>
  )
}
