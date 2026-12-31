import { ArrowRight } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { AnswerCache } from './AnswerCache'
import { consoleApi, type RequestLog, type RouteChoice, type RouterSettings } from './consoleApi'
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
function Settings() {
  const loaded = useLoad(consoleApi.routerSettings)
  const { isSending, error, send } = useSend()
  const settings = loaded.data
  const canEdit = can('model.edit')
  const save = (next: RouterSettings) =>
    void send(async () => {
      await consoleApi.setRouterSettings(next)
      loaded.retry()
    })
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          Auto Router <code className="tag">prism-auto</code>
        </h2>
        {settings && (
          <label className="router-switch">
            <input type="checkbox" checked={settings.is_on} disabled={!canEdit || isSending} onChange={(event) => save({ ...settings, is_on: event.target.checked })} />
            {settings.is_on ? '켜짐' : '꺼짐 (모두 고성능)'}
          </label>
        )}
      </div>
      <p className="muted">서비스가 모델 이름에 prism-auto를 적으면, 질문마다 저비용과 고성능 중 하나로 보내요. 바꾸면 다음 요청부터 적용돼요.</p>
      {(!settings || loaded.error) && <Waiting {...loaded} />}
      {settings && (
        <fieldset className="router-levels" disabled={!canEdit || isSending || !settings.is_on}>
          <legend>비용과 품질 중 어느 쪽을 우선할까요?</legend>
          {LEVELS.map((name, index) => (
            <label key={name}>
              <input type="radio" name="level" checked={settings.level === index + 1} onChange={() => save({ ...settings, level: index + 1 })} />
              <b>{name}</b>
              <span className="small muted">저비용 약 {SHARES[index]}%</span>
            </label>
          ))}
        </fieldset>
      )}
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
    </section>
  )
}

async function loadModels() {
  const [aliases, models] = await Promise.all([consoleApi.aliases(), consoleApi.models()])
  return { aliases, models: models.filter((model) => model.is_enabled) }
}

function Models() {
  const loaded = useLoad(loadModels)
  const { isSending, error, send } = useSend()
  const { data } = loaded
  function pick(alias: string, id: string) {
    const target = data?.models.find((model) => `${model.provider}/${model.model}` === id)
    if (!target) return
    void send(async () => {
      await consoleApi.setAlias(alias, target)
      loaded.retry()
    })
  }
  return (
    <section className="card">
      <div className="card-head">
        <h2>모델</h2>
        <a className="small" href={pageLink(ALIAS_PAGE)}>
          모델 별칭 관리
        </a>
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && (
        <ul className="router-tiers">
          {TIERS.map((tier) => {
            const found = data.aliases.find(({ alias }) => alias === tier.alias)
            return (
              <li key={tier.alias}>
                <b>{tier.name}</b>
                <span className="small muted">
                  {tier.alias} · {tier.use}
                </span>
                <select aria-label={`${tier.name} 모델`} value={found ? `${found.provider}/${found.model}` : ''} disabled={!can('model.edit') || isSending} onChange={(event) => pick(tier.alias, event.target.value)}>
                  {!found && <option value="">연결된 모델 없음</option>}
                  {data.models.map(({ provider, model }) => (
                    <option key={`${provider}/${model}`} value={`${provider}/${model}`}>
                      {model} ({provider})
                    </option>
                  ))}
                </select>
                {!found && <span className="small over">모델을 고르지 않으면 이쪽으로 간 요청은 실패해요</span>}
              </li>
            )
          })}
        </ul>
      )}
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
    </section>
  )
}

const usd = (value: string) => `$${Number(value).toLocaleString('en-US', { maximumFractionDigits: 4 })}`

function Savings() {
  const loaded = useLoad(consoleApi.routerSavings)
  const { data } = loaded
  return (
    <section className="card">
      <div className="card-head">
        <h2>최근 30일 절감액</h2>
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && (
        <>
          <dl className="summary router-savings">
            <div>
              <dt>절감액 (추정)</dt>
              <dd>{usd(data.saved_usd)}</dd>
            </div>
            <div>
              <dt>실제 비용</dt>
              <dd>{usd(data.cost_usd)}</dd>
            </div>
            <div>
              <dt>저비용으로 보낸 요청</dt>
              <dd>
                {data.fast_requests} / {data.requests}건
              </dd>
            </div>
          </dl>
          <p className="small muted">절감액은 저비용으로 보낸 요청을 같은 토큰 수로 고성능 모델에 보냈다고 계산한 값이에요.</p>
        </>
      )}
    </section>
  )
}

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
  semantic_cache: '저장된 답변 사용',
  router_off: 'Auto Router 꺼짐',
}
const tierOf = (alias: string) => TIERS.find((tier) => tier.alias === alias)?.name ?? alias

const LEVELS = ['품질 최우선', '품질 우선', '균형', '절약 우선', '절약 최우선']
/** 평가 자료에서 저비용으로 간 대략의 비율. 실제 비율은 질문에 따라 다르다 */
const SHARES = [20, 35, 50, 65, 80]

/** prism-auto 요청을 어떻게 나눌지 정하고, 질문 하나로 시험한다 */
export function AutoRouterPage({ isAdmin }: { isAdmin: boolean }) {
  return (
    <div className="router-page">
      <Settings />
      <Models />
      {isAdmin && <Savings />}
      {isAdmin && <AnswerCache />}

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
  const routed = loaded.data?.filter((r: RequestLog) => r.requested_alias === 'prism-auto' && r.cache_saved_usd === null) ?? []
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
