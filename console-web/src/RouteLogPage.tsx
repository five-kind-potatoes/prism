import { useEffect, useState } from 'react'
import { consoleApi, type RouteFactors, type RouteKind, type RouteLog, type RouteSearch } from './consoleApi'
import { ExportButton, filterFacts } from './ExportDialog'
import { msCell } from './exportFile'
import { addDays, today } from './format'
import { useLoad, Waiting } from './load'
import { pageLink } from './menu'
import { REQUEST_PAGE } from './RecentRequests'
import { Nothing, personColumn, State, teamColumn, timeColumn } from './RecordCells'
import { Choice, RecordFilters, useRowsThatFit } from './RecordFilters'
import { type Column, PagedTable, type Sort, tableOf } from './SortTable'
import { type PickedTeam, TeamButton } from './TeamPicker'

export const ROUTE_LOG_PAGE = '모델 라우팅/라우팅 기록'

export const TIERS = [
  { alias: 'prism-fast', name: '저비용', use: '간단한 질문' },
  { alias: 'prism-smart', name: '고성능', use: '어려운 질문과 아래 규칙에 걸린 요청' },
]
export const tierOf = (alias: string) => TIERS.find((tier) => tier.alias === alias)?.name ?? alias

/** gateway-api/router.go와 inference-api/router가 남기는 이유 */
const REASONS: Record<string, string> = {
  learned_router: '특징 점수',
  embedding_router: '예시 질문과 비교',
  low_similarity_ood: '처음 보는 유형',
  tool_use: '도구 사용 규칙',
  complex_input: '긴 요청 규칙',
  empty_query: '질문 없음',
  router_timeout: '라우터 시간 초과',
  router_fallback: '라우터 응답 없음',
  router_unconfigured: '라우터 설정 없음',
  router_off: '자동 라우팅 꺼짐',
  native_required: '공급사 지정 요청',
  policy: '정책에서 허용한 모델',
  record_only_fast: '기록만 (저비용 판단)',
  record_only_smart: '기록만 (고성능 판단)',
}
export const routeReason = (reason: string | null) => REASONS[reason ?? ''] ?? reason ?? '기록 없음'

/** console-api의 auto_router.py와 같아야 한다 */
const KINDS: Record<RouteKind, string> = { clear: '점수로 판단', unsure: '애매함', rule: '규칙', failed: '라우터 실패', other: '기타' }

/** 점수(0~1)와 기준선. 기준선 오른쪽이면 저비용이다 */
export function ScoreBar({ score, threshold }: { score: number | null; threshold: number | null }) {
  if (score === null || threshold === null) return null
  return (
    <span className="score" title={`점수 ${score.toFixed(2)}, 기준 ${threshold.toFixed(2)}. 기준 이상이면 저비용`}>
      <span className="score-bar" aria-hidden>
        <i style={{ width: `${score * 100}%` }} />
        <em style={{ left: `${threshold * 100}%` }} />
      </span>
      <b>{score.toFixed(2)}</b>
      <span className="small muted">기준 {threshold.toFixed(2)}</span>
    </span>
  )
}

/** 점수를 가장 크게 움직인 특징 세 가지 */
export function Factors({ factors }: { factors: RouteFactors | null }) {
  const top = Object.entries(factors ?? {})
    .sort(([, a], [, b]) => Math.abs(b) - Math.abs(a))
    .slice(0, 3)
  if (top.length === 0) return null
  return (
    <span className="factors">
      {top.map(([name, size]) => (
        <span key={name} className="small muted" title={`${size > 0 ? '저비용' : '고성능'} 쪽으로 ${Math.abs(size)}`}>
          {name} {size > 0 ? '→ 저비용' : '→ 고성능'}
        </span>
      ))}
    </span>
  )
}

const COLUMNS: (Column<RouteLog> & { sort: RouteSearch['sort'] })[] = [
  { ...personColumn<RouteLog>((r) => r.person), sort: 'person' },
  { ...teamColumn<RouteLog>((r) => r.place), sort: 'place' },
  {
    name: '서비스',
    sort: 'service',
    value: (r) => r.service,
    file: (r) => [r.service, r.task_name].filter(Boolean).join(' · '),
    show: (r) => (
      <span className="two-lines">
        <b>{r.service}</b>
        {r.task_name && <span className="small muted"> · {r.task_name}</span>}
      </span>
    ),
  },
  {
    name: '보낸 곳',
    size: 'c-alias',
    sort: 'alias',
    value: (r) => r.alias,
    file: (r) => tierOf(r.alias) + (r.picked_alias && r.picked_alias !== r.alias ? ` (라우터 선택: ${tierOf(r.picked_alias)})` : ''),
    show: (r) => (
      <>
        {tierOf(r.alias)}
        {r.picked_alias && r.picked_alias !== r.alias && <div className="small muted">라우터 선택: {tierOf(r.picked_alias)}</div>}
      </>
    ),
  },
  {
    name: '판단',
    size: 'c-judge',
    sort: 'kind',
    value: (r) => r.kind,
    file: (r) => (r.kind === 'unsure' ? '애매함' : routeReason(r.reason)),
    show: (r) => (
      <>
        {r.kind === 'failed' ? <State tone="bad">{routeReason(r.reason)}</State> : r.kind === 'unsure' ? <State tone="warn">애매함</State> : routeReason(r.reason)}
        {(r.kind === 'clear' || r.kind === 'unsure') && <Factors factors={r.factors} />}
      </>
    ),
  },
  // 규칙으로 보낸 요청의 점수는 결과에 쓰이지 않았으므로 보이지 않는다
  { name: '점수', size: 'c-score', sort: 'score', value: (r) => r.score, file: (r) => (r.score !== null && (r.kind === 'clear' || r.kind === 'unsure') ? Number(r.score.toFixed(2)) : null), show: (r) => (r.kind === 'clear' || r.kind === 'unsure' ? <ScoreBar score={r.score} threshold={r.threshold} /> : null) ?? <Nothing /> },
  { name: '판단 시간', size: 'c-took', sort: 'took', value: (r) => r.took_ms, file: (r) => msCell(r.took_ms), show: (r) => (r.took_ms === null ? <Nothing /> : `${r.took_ms}ms`) },
  { ...timeColumn<RouteLog>((r) => r.at), sort: 'at' },
]
const NEWEST: Sort = { name: '시각', isDown: true }
type SearchState = { query: string; place: PickedTeam | null; tier: string; kind: string; period: { start: string; end: string }; sort: Sort; page: number }
/** 마지막으로 찾은 조건. 요청 상세를 보고 돌아와도 그대로 보인다 */
let last: SearchState | undefined

/** prism-auto 요청마다 라우터가 어디로, 왜 보냈는지 보여준다. 줄을 누르면 그 요청의 상세로 간다 */
export function RouteLogPage() {
  const [state, setState] = useState<SearchState>(last ?? { query: '', place: null, tier: '', kind: '', period: { start: addDays(today(), -6), end: today() }, sort: NEWEST, page: 0 })
  const [query, setQuery] = useState(state.query) // 적는 중인 글자. 잠깐 멈추면 찾는다
  const [rowCount, listRef] = useRowsThatFit()
  const change = (next: Partial<SearchState>) => setState((before) => ({ ...before, page: 0, ...next }))
  useEffect(() => {
    last = state
  }, [state])
  useEffect(() => {
    if (query === state.query) return
    const timer = setTimeout(() => change({ query }), 300)
    return () => clearTimeout(timer)
  }, [query, state.query])
  const { place, tier, kind, period, sort, page } = state
  const search: RouteSearch = {
    query: state.query,
    place: place?.names ?? [],
    alias: TIERS.find(({ name }) => name === tier)?.alias ?? '',
    kind: Object.entries(KINDS).find(([, name]) => name === kind)?.[0] ?? '',
    ...period,
    sort: COLUMNS.find(({ name }) => name === sort.name)!.sort,
    is_down: sort.isDown,
    limit: rowCount,
    offset: page * rowCount,
  }
  const loaded = useLoad(() => consoleApi.routeLogs(search), JSON.stringify(search))
  const [data, setData] = useState(loaded.data)
  // 다음 것을 읽는 동안 앞의 목록을 그대로 둬서 화면이 깜빡이지 않게 한다
  if (loaded.data && loaded.data !== data) setData(loaded.data)
  const lastPage = data ? Math.max(0, Math.ceil(data.total / rowCount) - 1) : 0
  useEffect(() => {
    // 창이 커져 쪽이 줄었으면 마지막 쪽을 보인다
    if (loaded.data && page > lastPage) setState((before) => ({ ...before, page: lastPage }))
  }, [loaded.data, page, lastPage])
  const counts = data?.counts
  const share = (count: number, all = 0) => (all ? ` (${Math.round((count / all) * 100)}%)` : '')
  return (
    <section className="card">
      <h2 className="hidden-text">라우팅 기록</h2>
      {counts && (
        <dl className="summary route-summary">
          <div>
            <dt>자동 라우팅 요청</dt>
            <dd>{counts.requests.toLocaleString('ko-KR')}건</dd>
          </div>
          <div>
            <dt>저비용으로 보냄</dt>
            <dd>
              {counts.fast.toLocaleString('ko-KR')}건<span className="small muted">{share(counts.fast, counts.requests)}</span>
            </dd>
          </div>
          <div>
            <dt title="점수로 판단한 요청 중 점수가 기준에서 0.05 안쪽인 것">애매한 판단</dt>
            <dd>
              {counts.unsure.toLocaleString('ko-KR')}건<span className="small muted">{share(counts.unsure, counts.scored)}</span>
            </dd>
          </div>
          <div>
            <dt>라우터 실패</dt>
            <dd className={counts.failed > 0 ? 'over' : undefined}>{counts.failed.toLocaleString('ko-KR')}건</dd>
          </div>
          <div>
            <dt>판단 시간 (중앙값)</dt>
            <dd>{counts.took_ms === null ? '-' : `${Math.round(counts.took_ms)}ms`}</dd>
          </div>
        </dl>
      )}
      <RecordFilters
        name="라우팅 기록"
        hint="서비스, 직원, 업무, 모델, 요청 ID"
        query={query}
        onQuery={setQuery}
        period={period}
        onPeriod={(next) => change({ period: next })}
        action={
          <ExportButton
            page="라우팅 기록"
            facts={filterFacts(period, place, ['보낸 곳', tier], ['판단', kind], ['검색', state.query.trim()])}
            total={data?.total ?? 0}
            hasPeople
            make={async (limit) => ({ parts: [tableOf('라우팅 기록', COLUMNS, (await consoleApi.routeLogs({ ...search, limit, offset: 0 })).logs)] })}
          />
        }
      >
        <TeamButton picked={place} onPick={(next) => change({ place: next })} />
        <Choice name="보낸 곳" value={tier} options={TIERS.map(({ name }) => name)} onPick={(next) => change({ tier: next })} />
        <Choice name="판단" value={kind} options={Object.values(KINDS)} onPick={(next) => change({ kind: next })} />
      </RecordFilters>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      <div ref={listRef} className="action-list by-route" aria-busy={!loaded.data}>
        {data && data.total > 0 && (
          <PagedTable
            rows={data.logs}
            columns={COLUMNS}
            keyOf={(r) => r.id}
            onPick={(r) => {
              location.hash = pageLink(REQUEST_PAGE, r.id)
            }}
            sort={sort}
            onSort={(next) => change({ sort: next })}
            page={Math.min(page, lastPage)}
            last={lastPage}
            onPage={(next) => change({ page: next })}
          />
        )}
        {data?.total === 0 && <p className="muted home-empty">기록 없음</p>}
      </div>
    </section>
  )
}
