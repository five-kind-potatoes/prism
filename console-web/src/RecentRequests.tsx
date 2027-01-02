import { Check, ChevronLeft, Copy, Maximize2, X } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { consoleApi, ConsoleError, type Privacy, type RequestLog, type RequestSearch, type TeamKey } from './consoleApi'
import { ExportButton, filterFacts } from './ExportDialog'
import { addDays, daysSince, exactTime, timeLabel, today } from './format'
import { type Loading, useLoad, Waiting } from './load'
import { can, ifCan } from './login'
import { pageLink } from './menu'
import { KEY_PAGE } from './KeyPage'
import { Nothing, personColumn, State, teamColumn, timeColumn } from './RecordCells'
import { Choice, RecordFilters, useRowsThatFit } from './RecordFilters'
import { HitList } from './SecurityHits'
import { type Column, PagedTable, type Sort, tableOf } from './SortTable'
import { type PickedTeam, TeamButton } from './TeamPicker'

export const REQUEST_PAGE = '감사/AI 사용 기록'

/** 요청 분류. 서버의 app/requests.py와 같아야 한다. 재시도와 마스킹이 함께 있었던 요청은 두 분류에 모두 들어간다 */
const KINDS = ['응답 완료', '저장한 답변', '재시도 후 응답', '개인정보 마스킹', '개인정보 차단', '모델 권한 없음', '호출 한도 초과', '예산 한도 초과', '서비스 한도 초과', '직원 한도 초과', '조직 예산 초과', '응답 실패', '기타'] as const
type Kind = (typeof KINDS)[number]

/** 게이트웨이가 남기는 error_code마다 분류와 관리자가 알아야 할 설명을 둔다. 모델 공급사의 오류(provider_로 시작)는 아래에서 "응답 실패"가 된다 */
const ERRORS: Record<string, [kind: Kind, reason: string, label?: string]> = {
  personal_info_blocked: ['개인정보 차단', '가드레일에서 막기로 정한 내용이 탐지되어 모델 호출을 차단했어요.'],
  model_not_allowed: ['모델 권한 없음', '이 Prism 키에 허용되지 않은 모델이라 호출을 차단했어요.'],
  rate_limited: ['호출 한도 초과', '분당 호출 한도를 초과해 모델 호출을 차단했어요. 잠시 뒤 다시 요청할 수 있어요.'],
  request_exceeds_rate_limit: ['호출 한도 초과', '요청 하나가 분당 토큰 한도보다 커서 모델 호출을 차단했어요.'],
  budget_exceeded: ['예산 한도 초과', '팀의 이번 달 예산 한도를 초과해 모델 호출을 차단했어요.'],
  service_limit_exceeded: ['서비스 한도 초과', '서비스의 이번 달 한도를 초과해 모델 호출을 차단했어요. 팀 예산과는 따로 정한 한도예요.'],
  employee_limit_exceeded: ['직원 한도 초과', '직원의 이번 달 한도를 초과해 모델 호출을 차단했어요. 팀 예산과는 따로 정한 한도예요.'],
  org_budget_exceeded: ['조직 예산 초과', '팀이 속한 위 조직의 이번 달 예산을 초과해 모델 호출을 차단했어요. 팀 예산은 남아 있을 수 있어요.'],
  employee_required: ['기타', '질문한 직원의 팀이 비용을 내는 서비스인데 요청에 사번이 없어 모델 호출을 차단했어요.', '사번 없음'],
  employee_not_found: ['기타', '요청에 적힌 사번이 직원 명단에 없어 모델 호출을 차단했어요.', '명단에 없는 직원'],
  employee_inactive: ['기타', '사용이 중지된 직원이라 모델 호출을 차단했어요.', '사용 중지된 직원'],
  employee_team_missing: ['기타', '직원의 소속 팀이 없어 비용을 낼 팀을 정하지 못했어요.', '소속 팀 없음'],
  employee_check_unavailable: ['기타', '직원 명단을 확인하지 못해 모델 호출을 차단했어요.', '직원 확인 불가'],
  client_disconnected: ['기타', '응답이 끝나기 전에 서비스나 사용자가 연결을 종료했어요.', '연결 종료'],
  privacy_check_unavailable: ['기타', '개인정보를 검사하지 못해 모델 호출을 차단했어요.', '개인정보 검사 불가'],
  limit_check_unavailable: ['기타', '예산과 호출 한도를 확인하지 못해 모델 호출을 차단했어요.', '한도 확인 불가'],
  cost_not_predictable: ['기타', '최대 비용을 미리 계산할 수 없어 모델 호출을 차단했어요.', '비용 예측 불가'],
  unsupported_parameter: ['기타', '모델이 지원하지 않는 항목이 있어 요청을 처리하지 못했어요.', '미지원 항목'],
  provider_not_configured: ['응답 실패', '이 모델의 공급사 키가 등록되지 않아 모델을 호출하지 못했어요.'],
  internal_ai_unavailable: ['응답 실패', '사내 AI로만 보내게 승인한 정보가 있는데 사내 AI를 쓸 수 없어 보내지 않았어요.', '사내 AI 사용 불가'],
  provider_key_unavailable: ['응답 실패', '공급사 키를 확인하지 못해 모델을 호출하지 못했어요.'],
  provider_rejected_request: ['응답 실패', '모델 공급사가 요청 내용을 거절했어요. 서비스가 보낸 항목을 확인해야 해요.'],
  stream_interrupted: ['응답 실패', '응답을 보내던 중에 모델 공급사와의 연결이 끊겼어요.'],
  internal_error: ['기타', 'Prism 내부 오류로 요청을 처리하지 못했어요.', '내부 오류'],
}

/** 라우터(inference-api, gateway-api/router.go)가 남기는 이유 */
const ROUTE_REASONS: Record<string, string> = {
  tool_use: '도구를 쓰는 요청',
  complex_input: '질문이나 자료가 긴 요청',
  low_similarity_ood: '처음 보는 유형이라 고성능 모델 사용',
  empty_query: '질문에 글이 없어 고성능 모델 사용',
  router_fallback: '라우터가 응답하지 않아 고성능 모델 사용',
  router_timeout: '라우터의 답이 늦어 고성능 모델 사용',
  native_required: '이 요청을 처리할 수 있는 공급사의 모델 사용',
  policy: '정책에서 허용한 모델',
  router_unconfigured: '라우터가 설정되지 않아 고성능 모델 사용',
  router_off: 'Auto Router가 꺼져 있어 고성능 모델 사용',
  record_only_fast: '라우터는 저비용으로 판단 (기록만, 고성능 모델 사용)',
  record_only_smart: '라우터도 고성능으로 판단 (기록만)',
}
function routeReason(r: RequestLog): string {
  if (r.route_reason === 'embedding_router' || r.route_reason === 'learned_router') return r.model_alias === 'prism-fast' ? '쉬운 질문' : '어려운 질문'
  return ROUTE_REASONS[r.route_reason ?? ''] ?? r.route_reason ?? '기록 없음'
}

const countNumbers = (r: RequestLog) => Object.values(r.personal_info ?? {}).reduce((a, b) => a + b, 0)

/** 요청 하나의 결과. 실패하거나 차단된 것만 빨간색으로 눈에 띄게 한다 */
export function result(r: RequestLog): { kinds: Kind[]; isStopped: boolean; label: string; reason: string } {
  if (r.error_code) {
    const [kind, reason, label = kind] = ERRORS[r.error_code] ?? ['응답 실패', '모델 공급사의 오류나 시간 초과로 응답을 완료하지 못했어요.']
    // 개인정보를 가린 뒤 실패한 요청은 두 종류에 모두 넣는다. 통계도 가린 요청으로 센다
    const kinds: Kind[] = r.personal_info && kind !== '개인정보 차단' ? [kind, '개인정보 마스킹'] : [kind]
    return { kinds, isStopped: r.error_code !== 'client_disconnected', label, reason }
  }
  const notes: [kind: Kind, label: string, reason: string][] = []
  if ((r.attempts ?? 1) > 1) notes.push(['재시도 후 응답', '재시도 후 응답', '이전 호출이 실패해 재시도하거나 예비 모델로 전환했어요.'])
  if (r.personal_info) notes.push(['개인정보 마스킹', `개인정보 ${countNumbers(r)}건 마스킹`, '탐지된 개인정보를 마스킹해 모델에 전송하고, 응답에서 원래 값으로 복원했어요.'])
  if (r.answer_reuse) notes.push(['저장한 답변', '저장한 답변', `${r.answer_reuse === 'same' ? '같은 질문' : '말투만 다른 질문'}에 저장해 둔 답변을 보내, AI를 부르지 않았어요.`])
  if (notes.length === 0) notes.push(['응답 완료', '응답 완료', ''])
  return {
    kinds: notes.map(([kind]) => kind),
    isStopped: false,
    label: notes.map(([, label]) => label).join(' · '),
    reason: notes.map(([, , reason]) => reason).join(' '),
  }
}

function Result({ request }: { request: RequestLog }) {
  const { isStopped, label } = result(request)
  return <State tone={isStopped ? 'bad' : label === '개인정보 마스킹' ? 'masked' : 'plain'}>{label}</State>
}

const usd = (amount: string | null) => (amount === null ? '없음' : `$${Number(amount).toFixed(5)}`)
/** 명단에 없는 직원은 받은 사번을 그대로 보인다 */
const nameOf = (r: RequestLog) => r.employee ?? r.user_id
const link = (r: RequestLog) => pageLink(REQUEST_PAGE, r.id)
const ofTeam = (requests: RequestLog[], team?: string) => requests.filter((r) => !team || r.team === team)

/** 최근 24시간의 요청. 서버가 최근 100건만 보내므로 요청이 많으면 일부만 들어 있다 */
const lastDay = (requests: RequestLog[], team?: string) => ofTeam(requests, team).filter((r) => Date.now() - Date.parse(r.created_at) < 24 * 60 * 60_000)

function ago(time: string): string {
  const minutes = Math.floor((Date.now() - Date.parse(time)) / 60_000)
  return minutes < 60 ? `${minutes}분 전` : timeLabel(time)
}

/** 7일 안에 만료되는 Prism 키. 이미 교체한 키는 뺀다. 만료되면 그 서비스의 요청이 모두 거절된다. 급한 것부터 */
const expiringKeys = (all: TeamKey[], team?: string) =>
  all
    .filter((key) => (!team || key.team === team) && key.status === '사용 중')
    .flatMap((key) => (key.expires_at ? [{ ...key, expires: key.expires_at, days: -daysSince(key.expires_at) }] : []))
    .filter(({ days }) => days <= 7)
    .sort((a, b) => a.days - b.days)

/** 홈의 주요 이슈. 최근 24시간에 차단되거나 실패한 요청을 최근 것부터 하나씩 보여준다. 줄을 누르면 그 요청의 상세로 간다 */
export function IssuesCard({ team }: { team?: string }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const requests = useLoad(consoleApi.requests)
  const issues = lastDay(requests.data ?? [], team).filter((r) => result(r).isStopped)
  const loadedKeys = useLoad(() => ifCan('key.view', consoleApi.keys, []))
  const keys = expiringKeys(loadedKeys.data ?? [], team)
  return (
    <section className="card request-card">
      <div className="request-head">
        <h2>
          주요 이슈 <span className="small muted">최근 {issues.length + keys.length}건</span>
        </h2>
        <button className="icon" aria-label="요청 기록 크게 보기" title="요청 기록 크게 보기" onClick={() => dialog.current?.showModal()}>
          <Maximize2 size={16} aria-hidden />
        </button>
      </div>
      {(!requests.data || requests.error) && <Waiting {...requests} />}
      {loadedKeys.error && <Waiting {...loadedKeys} />}
      {requests.data && loadedKeys.data && issues.length + keys.length === 0 && <p className="muted home-empty">확인할 이슈가 없어요.</p>}
      <ul className="request-list">
        {keys.map((key) => (
          <li key={key.id}>
            <a className="request-row" href={pageLink(KEY_PAGE)}>
              <span>Prism 키 만료 예정</span>
              <b>{key.days === 0 ? '오늘' : `${key.days}일 남음`}</b>
              <span className="small muted">
                {key.team} {key.name}
              </span>
              <span className="small muted">{exactTime(key.expires).slice(0, 10)}</span>
            </a>
          </li>
        ))}
        {issues.map((r) => (
          <li key={r.id}>
            <a className="request-row" href={link(r)}>
              <span>{result(r).label}</span>
              <span className="small muted">{ago(r.created_at)}</span>
              <span className="small muted">
                {r.team} {r.service}
              </span>
              <span className="small muted">{nameOf(r)}</span>
            </a>
          </li>
        ))}
      </ul>
      {/* 창 바깥을 눌러도 닫힌다 */}
      <dialog ref={dialog} className="wide" aria-labelledby="requests-title" onClick={(event) => event.target === event.currentTarget && dialog.current?.close()}>
        <div className="request-window">
          <div className="row">
            <h2 id="requests-title">요청 기록</h2>
            <button className="icon" aria-label="닫기" onClick={() => dialog.current?.close()}>
              <X size={20} aria-hidden />
            </button>
          </div>
          {requests.data && <RequestTable requests={requests.data} team={team} />}
        </div>
      </dialog>
    </section>
  )
}

/** 거르기 단추와 최근 요청 목록. 홈의 큰 창이 쓴다 */
function RequestTable({ requests, team }: { requests: RequestLog[]; team?: string }) {
  const [kind, setKind] = useState<Kind>() // 비어 있으면 전체
  const items = ofTeam(requests, team)
  const shown = items.filter((r) => !kind || result(r).kinds.includes(kind))
  return (
    <>
      <div className="tabs request-tabs" role="group" aria-label="거르기">
        {[undefined, ...KINDS].map((k) => (
          <button key={k ?? '전체'} aria-pressed={k === kind} onClick={() => setKind(k)}>
            {k ?? '전체'} {k ? items.filter((r) => result(r).kinds.includes(k)).length : items.length}
          </button>
        ))}
      </div>
      {shown.length === 0 && <p className="muted home-empty">해당하는 요청이 없어요.</p>}
      <ul className="rows request-table">
        {shown.length > 0 && (
          <li className="small muted request-columns" aria-hidden>
            {['요청 ID', '서비스', '팀', '직원', '응답 모델', '결과', '요청 시각'].map((name) => (
              <span key={name}>{name}</span>
            ))}
          </li>
        )}
        {shown.map((r) => (
          <li key={r.id}>
            <a href={link(r)}>
              <span className="small muted request-id" title={r.id}>
                {r.id.slice(0, 8)}
              </span>
              <span>{r.service}</span>
              <span className="muted">{r.team}</span>
              <span className="muted">{nameOf(r) ?? '미입력'}</span>
              <span className="muted">
                <span className="phone-only">
                  {r.team} · {nameOf(r) ?? '직원 ID 미입력'} ·{' '}
                </span>
                {r.provider_model ?? '모델 미호출'}
                {r.requested_alias && ' (자동 선택)'}
              </span>
              <Result request={r} />
              <span className="small muted">{exactTime(r.created_at)}</span>
            </a>
          </li>
        ))}
      </ul>
    </>
  )
}

/** 마지막으로 본 목록의 주소 */
let listLink = pageLink(REQUEST_PAGE)

/** 감사 > AI 사용 기록. 주소에 요청 ID가 있으면 그 요청의 상세를 보여준다 */
export function RequestsPage({ id, section }: { id?: string; section?: string }) {
  // 보안통계와 보안총괄에서 누른 조건의 목록. 개발자는 볼 수 없다
  const isHits = can('security_record.view') && section?.startsWith('hits?') === true
  // 그 목록에서 상세를 열었으면 "요청 목록"도 그 목록으로 돌아간다
  useEffect(() => {
    if (id === undefined) listLink = isHits ? location.hash : pageLink(REQUEST_PAGE)
  }, [id, section, isHits])
  if (id !== undefined) return <RequestDetailPage key={id} id={id} />
  if (isHits)
    return (
      <>
        <a className="back-link" href={pageLink(REQUEST_PAGE)}>
          <ChevronLeft size={16} aria-hidden />
          전체 기록
        </a>
        <HitList section={section!} />
      </>
    )
  return section === 'blocked' || section === 'masked' ? <RequestListPage key={section} privacy={section} /> : <RequestListPage key="all" />
}

/** 보안총괄의 막음과 가림. 누르면 AI 사용 기록이 이 종류만 고른 채로 열린다 */
export const PRIVACY: Record<Privacy, string> = { blocked: '막음', masked: '가림' }
const PRIVACY_KIND: Record<Privacy, Kind> = { blocked: '개인정보 차단', masked: '개인정보 마스킹' }

const COLUMNS: (Column<RequestLog> & { sort: RequestSearch['sort'] })[] = [
  { ...personColumn<RequestLog>(nameOf), sort: 'person' },
  { ...teamColumn<RequestLog>((r) => r.place), sort: 'place' },
  { name: '서비스', sort: 'service', value: (r) => r.service, show: (r) => <b className="two-lines">{r.service}</b> },
  {
    name: '응답 모델',
    size: 'c-model',
    sort: 'model',
    value: (r) => r.provider_model,
    file: (r) => r.provider_model && r.provider_model + (r.requested_alias ? ' (자동 선택)' : ''),
    show: (r) =>
      r.provider_model ? (
        <span className="two-lines">
          {r.provider_model}
          {r.requested_alias && ' (자동 선택)'}
        </span>
      ) : (
        <Nothing />
      ),
  },
  { name: '요청 ID', size: 'c-id', sort: 'id', value: (r) => r.id, file: (r) => r.id.slice(0, 8), show: (r) => <span className="small muted request-id">{r.id.slice(0, 8)}</span> },
  { name: '결과', size: 'c-result', sort: 'kind', value: (r) => result(r).label, show: (r) => <Result request={r} /> },
  { ...timeColumn<RequestLog>((r) => r.created_at), sort: 'at' },
]
type ListState = { query: string; kind: string; place: PickedTeam | null; period: { start: string; end: string }; sort: Sort; page: number }
const NEWEST: Sort = { name: '시각', isDown: true }
/** 마지막으로 찾은 조건. 상세를 보고 돌아와도 그대로 보인다 */
let lastSearch: ListState = { query: '', kind: '', place: null, period: { start: '', end: '' }, sort: NEWEST, page: 0 }

/** 남아 있는 모든 요청에서 찾는다. 건수가 많아서 거르고 정렬하고 쪽을 나누는 일을 서버가 한다 */
function RequestListPage({ privacy }: { privacy?: Privacy }) {
  const [state, setState] = useState<ListState>(privacy ? { query: '', kind: PRIVACY_KIND[privacy], place: null, period: { start: addDays(today(), -6), end: today() }, sort: NEWEST, page: 0 } : lastSearch)
  const [query, setQuery] = useState(state.query) // 적는 중인 글자. 잠깐 멈추면 찾는다
  const [rowCount, listRef] = useRowsThatFit()
  const { kind, place, period, sort, page } = state
  const change = (next: Partial<ListState>) => setState((before) => ({ ...before, page: 0, ...next }))
  useEffect(() => {
    lastSearch = state
  }, [state])
  useEffect(() => {
    if (query === state.query) return
    const timer = setTimeout(() => change({ query }), 300)
    return () => clearTimeout(timer)
  }, [query, state.query])
  const search: RequestSearch = { query: state.query, kind, place: place?.names ?? [], ...period, sort: COLUMNS.find(({ name }) => name === sort.name)!.sort, is_down: sort.isDown, limit: rowCount, offset: page * rowCount }
  const loaded = useLoad(() => consoleApi.searchRequests(search), JSON.stringify(search))
  const [data, setData] = useState(loaded.data)
  // 다음 것을 읽는 동안 앞의 목록을 그대로 둬서 화면이 깜빡이지 않게 한다
  if (loaded.data && loaded.data !== data) setData(loaded.data)
  const last = data ? Math.max(0, Math.ceil(data.total / rowCount) - 1) : 0
  useEffect(() => {
    // 창이 커져 쪽이 줄었으면 마지막 쪽을 보인다
    if (loaded.data && page > last) setState((before) => ({ ...before, page: last }))
  }, [loaded.data, page, last])
  return (
    <section className="card">
      <h2 className="hidden-text">AI 사용 기록</h2>
      <RecordFilters
        name="AI 사용 기록"
        hint="직원, 서비스, 모델, 요청 ID"
        query={query}
        onQuery={setQuery}
        period={period}
        onPeriod={(next) => change({ period: next })}
        action={
          <ExportButton
            page="AI 사용 기록"
            facts={filterFacts(period, place, ['결과', kind], ['검색', state.query.trim()])}
            total={data?.total ?? 0}
            hasPeople
            make={async (limit) => ({ parts: [tableOf('AI 사용 기록', COLUMNS, (await consoleApi.searchRequests({ ...search, limit, offset: 0 })).requests)] })}
          />
        }
      >
        <TeamButton picked={place} onPick={(next) => change({ place: next })} />
        <Choice name="결과" value={kind} options={KINDS} onPick={(next) => change({ kind: next })} />
      </RecordFilters>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      <div ref={listRef} className="action-list by-request" aria-busy={!loaded.data}>
        {data && data.total > 0 && (
          <PagedTable
            rows={data.requests}
            columns={COLUMNS}
            keyOf={(r) => r.id}
            onPick={(r) => {
              location.hash = link(r)
            }}
            sort={sort}
            onSort={(next) => change({ sort: next })}
            page={Math.min(page, last)}
            last={last}
            onPage={(next) => change({ page: next })}
          />
        )}
        {data?.total === 0 && <p className="muted home-empty">기록 없음</p>}
      </div>
    </section>
  )
}

/** 없는 요청이면 null을 받는다. 서버 오류와 구분해서 안내한다 */
const findRequest = (id: string) =>
  consoleApi.request(id).catch((error: unknown) => {
    if (error instanceof ConsoleError && error.status === 404) return null
    throw error
  })

function RequestDetailPage({ id }: { id: string }) {
  const request: Loading<{ found: RequestLog | null }> = useLoad(() => findRequest(id).then((found) => ({ found })))
  return (
    <>
      <a className="back-link" href={listLink}>
        <ChevronLeft size={16} aria-hidden />
        요청 목록
      </a>
      {!request.data ? (
        <Waiting {...request} />
      ) : request.data.found ? (
        <RequestDetail request={request.data.found} />
      ) : (
        <p className="muted home-empty">없는 요청이에요. 요청 ID를 다시 확인해 주세요.</p>
      )}
    </>
  )
}

/** 요청 ID 전체와 복사 단추. 개발자가 받은 X-Request-ID와 견주어 볼 수 있다 */
function RequestId({ id }: { id: string }) {
  const [isCopied, setIsCopied] = useState(false)
  const Icon = isCopied ? Check : Copy
  return (
    <p className="request-id-line">
      <span className="muted">요청 ID</span>
      <span className="request-id">{id}</span>
      <button className="icon" aria-label={isCopied ? '복사했어요' : '요청 ID 복사'} title="복사" onClick={() => navigator.clipboard.writeText(id).then(() => setIsCopied(true), () => {})}>
        <Icon size={16} aria-hidden />
      </button>
    </p>
  )
}

function RequestDetail({ request: r }: { request: RequestLog }) {
  const { isStopped, reason } = result(r)
  const seconds = (ms: number | null) => (ms === null ? '없음' : `${(ms / 1000).toFixed(ms < 100 ? 2 : 1)}초`)
  const count = (value: number | null) => (value === null ? '없음' : `${value.toLocaleString('ko-KR')}개`)
  return (
    <>
      <section className="card request-detail">
        <div className="card-head">
          <h2>{r.service}</h2>
          <Result request={r} />
        </div>
        <p className="muted">
          {r.team} · {exactTime(r.created_at)}
        </p>
        <RequestId key={r.id} id={r.id} />
        {reason && <p className={isStopped ? 'notice danger' : 'request-reason'}>{reason}</p>}
      </section>
      <div className="request-facts">
        <Facts
          title="요청"
          items={[
            ['모델 별칭', r.model_alias],
            ...(r.requested_alias ? ([['자동 선택', `${r.requested_alias} · ${routeReason(r)}`]] as [string, ReactNode][]) : []),
            ['업무 이름', r.task_name ?? '없음'],
            ['직원', nameOf(r) ?? '미입력'],
            ['부서', r.place],
            ['직원 ID', r.user_id ?? '미입력'],
            ['프롬프트 버전', r.prompt_version ?? '없음'],
          ]}
        />
        <Facts
          title="응답"
          items={[
            ['응답 모델', r.provider_model ?? '모델 미호출'],
            ['모델 호출 횟수', r.attempts === null ? '기록 없음' : `${r.attempts}회`],
            ...(r.trimmed_turns === null ? [] : [['긴 대화 줄이기', `앞부분의 질문 ${r.trimmed_turns}개를 빼고 보냄`] as [string, string]]),
            ['첫 토큰 응답 시간', seconds(r.first_token_ms)],
            ['총 응답 시간', seconds(r.latency_ms)],
          ]}
        />
        <Facts
          title="비용"
          items={[
            ['실제 비용', usd(r.cost_usd)],
            ['예산 차감액', usd(r.budget_usd)],
            ...(r.saved_usd === null ? [] : [['아낀 금액', usd(r.saved_usd)] as [string, string]]),
            ['입력 토큰', count(r.input_tokens)],
            ['출력 토큰', count(r.output_tokens)],
          ]}
        />
        <Facts
          title="개인정보 탐지"
          items={[
            ...Object.entries(r.personal_info ?? {}).map(([kind, n]): [string, string] => [kind, `${n}건 ${r.error_code === 'personal_info_blocked' ? '차단' : '마스킹'}`]),
            ...Object.entries(r.logged_info ?? {}).map(([kind, n]): [string, string] => [kind, `${n}건 기록만`]),
            ...(r.exception_ids?.length ? [['보안 예외 적용', r.exception_ids.map((id) => `${id}번`).join(', ')] as [string, string]] : []),
            ...(r.confidential_score === null ? [] : [['기밀 점수', `${Math.round(r.confidential_score * 100)}점`] as [string, string]]),
            ...(r.personal_info || r.logged_info ? [] : [['탐지 항목', '없음'] as [string, string]]),
          ]}
        />
      </div>
      <p className="small muted request-note">이 기록에는 요청과 응답의 원문, 탐지된 개인정보를 남기지 않아요. 응답 코드 {r.status_code}</p>
    </>
  )
}

function Facts({ title, items }: { title: string; items: [string, ReactNode][] }) {
  return (
    <section className="card">
      <h2>{title}</h2>
      <dl>
        {items.map(([label, value]) => (
          <div key={label} className="row">
            <dt className="muted">{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}
