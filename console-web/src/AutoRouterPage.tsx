import { ArrowRight } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { consoleApi, type RouteChoice, type RouterSettings } from './consoleApi'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { Factors, ROUTE_LOG_PAGE, routeReason, ScoreBar, tierOf, TIERS } from './RouteLogPage'
import { ALIAS_PAGE } from './AliasPage'
import { pageLink } from './menu'

export const ROUTER_PAGE = '모델 라우팅/라우팅 설정'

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
          자동 라우팅 <code className="tag">prism-auto</code>
        </h2>
        {settings && (
          <label className="router-switch">
            <input type="checkbox" checked={settings.is_on} disabled={!canEdit || isSending} onChange={(event) => save({ ...settings, is_on: event.target.checked })} />
            <span className={`state ${settings.is_on ? 'on' : 'off'}`}>{settings.is_on ? '켜짐' : '꺼짐 (모두 고성능)'}</span>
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

/** 위에서부터 차례로 본다. 규칙의 숫자는 inference-api/router/router.py와 같아야 한다 */
const STEPS = [
  { name: '도구를 쓰는 요청', note: '도구(tool) 호출이 있으면 바로 고성능으로 보내요. Claude Code와 Codex의 요청은 대부분 여기에 들어가요.', to: '고성능' },
  { name: '긴 요청', note: '질문 1,200자, 코드 25줄, 참고 자료 2,000자 중 하나라도 이상이면 바로 고성능으로 보내요.', to: '고성능' },
  { name: '특징 점수', note: '글 길이, 물음표, 제약 표현, 추론 단어 같은 특징 10가지로 점수를 내고, 위에서 고른 기준 이상이면 저비용으로 보내요.', to: '점수에 따라' },
  { name: '라우터가 답하지 못할 때', note: '시간 안에 답이 없거나 고장 나면 품질이 떨어지지 않게 고성능으로 보내요.', to: '고성능' },
]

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

      <section className="card">
        <div className="card-head">
          <h2>판단하는 순서</h2>
          {can('record.view') && (
            <a className="small" href={pageLink(ROUTE_LOG_PAGE)}>
              실제 기록 보기
            </a>
          )}
        </div>
        <ol className="router-list">
          {STEPS.map(({ name, note, to }) => (
            <li key={name}>
              <div>
                <b>{name}</b>
                <p className="small muted">{note}</p>
              </div>
              <span className="tag">{to}</span>
            </li>
          ))}
        </ol>
      </section>

      <TestRouting />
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
        <h2>질문으로 시험</h2>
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
        <div className="router-result" role="status">
          <ArrowRight size={16} aria-hidden />
          <b>{tierOf(result.alias)}</b>
          <span className="muted">{routeReason(result.reason)}</span>
          <ScoreBar score={result.score} threshold={result.threshold} />
          <Factors factors={result.factors} />
        </div>
      )}
    </section>
  )
}
