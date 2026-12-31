import { ArrowRight } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { consoleApi, type RequestLog, type RouteChoice } from './consoleApi'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { ALIAS_PAGE } from './AliasPage'
import { pageLink } from './menu'
import { REQUEST_PAGE } from './RecentRequests'

export const ROUTER_PAGE = 'AI 모델관리/Auto Router'

const TIERS = [
  { alias: 'prism-fast', name: '저비용', use: '간단한 질문' },
  { alias: 'prism-smart', name: '고성능', use: '어려운 질문과 아래 규칙에 걸린 요청' },
]
const METHODS = [
  { name: '임베딩 분류', note: '질문의 뜻을 보고 저비용으로 충분한지 판단해요.', isOn: true },
  { name: '키워드 규칙', note: '정한 낱말이 있으면 지정한 모델로 보내요.', isOn: false },
  { name: 'LLM 분류', note: '작은 LLM에게 난이도를 물어봐요.', isOn: false },
]
/** router-api/app/router.py의 규칙과 같아야 한다 */
const RULES = [
  ['도구 사용', '도구(tool)를 쓰는 요청'],
  ['긴 요청', '1,200자 이상'],
  ['긴 코드', '25줄 이상'],
  ['긴 참고 자료', '2,000자 이상'],
]
const REASONS: Record<string, string> = {
  learned_router: '임베딩 분류',
  embedding_router: '임베딩 분류',
  tool_use: '도구 사용 규칙',
  complex_input: '긴 요청·코드 규칙',
  empty_query: '질문 없음',
}
const tierOf = (alias: string) => TIERS.find((tier) => tier.alias === alias)?.name ?? alias

/** prism-auto 요청이 어떻게 나뉘는지 보여주고, 질문 하나로 시험한다. 설정은 서버에 저장할 곳이 아직 없어 바꾸지 못한다 */
export function AutoRouterPage() {
  const aliases = useLoad(consoleApi.aliases)
  return (
    <div className="router-page">
      <section className="card">
        <div className="card-head">
          <h2>Auto Router</h2>
          <code className="tag">prism-auto</code>
        </div>
        <p className="muted">서비스가 모델 이름에 prism-auto를 적으면, 질문마다 아래 두 모델 중 하나로 보내요.</p>
        {(!aliases.data || aliases.error) && <Waiting {...aliases} />}
        {aliases.data && (
          <ul className="router-tiers">
            {TIERS.map((tier) => {
              const found = aliases.data?.find(({ alias }) => alias === tier.alias)
              return (
                <li key={tier.alias}>
                  <span className="small muted">{tier.name}</span>
                  <b>{found ? found.model : '연결된 모델 없음'}</b>
                  <span className="small muted">
                    {tier.alias} · {tier.use}
                  </span>
                  {!found && <span className="small over">이쪽으로 간 요청은 실패해요</span>}
                </li>
              )
            })}
          </ul>
        )}
        <a className="small" href={pageLink(ALIAS_PAGE)}>
          연결 모델 바꾸기
        </a>
      </section>

      <div className="router-columns">
        <section className="card">
          <div className="card-head">
            <h2>분류 방법</h2>
          </div>
          <ul className="router-list">
            {METHODS.map(({ name, note, isOn }) => (
              <li key={name}>
                <div>
                  <b>{name}</b>
                  <p className="small muted">{note}</p>
                </div>
                {isOn ? <span className="tag">사용 중</span> : <span className="soon">준비 중</span>}
              </li>
            ))}
          </ul>
        </section>
        <section className="card">
          <div className="card-head">
            <h2>항상 고성능으로 보내는 요청</h2>
          </div>
          <ul className="router-list">
            {RULES.map(([name, note]) => (
              <li key={name}>
                <b>{name}</b>
                <span className="small muted">{note}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>

      <TestRouting />
      {can('record.view') && <RecentRoutes />}
    </div>
  )
}

function TestRouting() {
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<RouteChoice | null>(null)
  const { isSending, error, send } = useSend()
  function submit(event: FormEvent) {
    event.preventDefault()
    setResult(null)
    void send(async () => setResult(await consoleApi.testRoute(query)))
  }
  return (
    <section className="card">
      <div className="card-head">
        <h2>Test Routing</h2>
      </div>
      <p className="muted">질문이 어느 모델로 가는지 확인해요. 모델은 부르지 않아 비용이 없고, 질문은 저장하지 않아요.</p>
      <form className="router-test" onSubmit={submit}>
        <textarea aria-label="시험할 질문" rows={3} maxLength={20000} value={query} placeholder="예: 연차 신청은 어떻게 해?" onChange={(event) => setQuery(event.target.value)} />
        <button className="primary" disabled={isSending || !query.trim()}>
          {isSending ? '확인 중' : '시험'}
        </button>
      </form>
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {result && (
        <p className="router-result" role="status">
          <ArrowRight size={16} aria-hidden />
          <b>{tierOf(result.alias)}</b>
          <span className="muted">
            {result.alias} · {REASONS[result.reason] ?? result.reason}
          </span>
        </p>
      )}
    </section>
  )
}

function RecentRoutes() {
  const loaded = useLoad(consoleApi.requests)
  const routed = loaded.data?.filter((r: RequestLog) => r.requested_alias === 'prism-auto') ?? []
  const fast = routed.filter((r) => r.model_alias === 'prism-fast').length
  const percent = routed.length ? Math.round((fast / routed.length) * 100) : 0
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          최근 라우팅 <span className="muted">{routed.length}</span>
        </h2>
        <a className="small" href={pageLink(REQUEST_PAGE)}>
          전체 기록
        </a>
      </div>
      {(!loaded.data || loaded.error) && <Waiting {...loaded} />}
      {loaded.data && routed.length === 0 && <p className="muted home-empty">최근 요청 중에 prism-auto 요청이 없어요.</p>}
      {routed.length > 0 && (
        <>
          <div className="router-share" role="img" aria-label={`저비용 ${percent}%, 고성능 ${100 - percent}%`}>
            <span style={{ width: `${percent}%` }} />
          </div>
          <p className="row small">
            <span>
              저비용 <b>{percent}%</b> ({fast}건)
            </span>
            <span className="muted">
              고성능 <b>{100 - percent}%</b> ({routed.length - fast}건)
            </span>
          </p>
          <ul className="router-list">
            {routed.slice(0, 8).map((r) => (
              <li key={r.id}>
                <span>
                  <b>{tierOf(r.model_alias)}</b> <span className="small muted">{REASONS[r.route_reason ?? ''] ?? r.route_reason}</span>
                </span>
                <a className="small muted" href={pageLink(REQUEST_PAGE, r.id)}>
                  {r.service} · {new Date(r.created_at).toLocaleString('ko-KR')}
                </a>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}
