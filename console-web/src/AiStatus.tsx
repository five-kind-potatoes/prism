import { CircleCheck, CircleX, KeyRound, RotateCw, TriangleAlert } from 'lucide-react'
import { useEffect } from 'react'
import { consoleApi, needsKey, type Target } from './consoleApi'
import { type Loading, useLoad, Waiting } from './load'
import { pageLink } from './menu'

export const STATUS_PAGE = 'AI 모델관리/AI 상태'

/** 게이트웨이가 알려주는 상태는 평소, 중단, 복귀 중 10%, 복귀 중 50%다. 키 없음은 콘솔이 더한 것이다 */
type State = string
type ModelNow = Target & { id: string; state: State }
type Route = { alias: string; models: ModelNow[] }
type Status = { models: ModelNow[]; routes: Route[] }

/** 게이트웨이 두 대는 상태를 Redis에서 함께 쓰므로 어느 쪽이 답해도 같다 */
async function load(): Promise<Status> {
  const [states, models, keys, aliases] = await Promise.all([consoleApi.modelStates(), consoleApi.models(), consoleApi.providerKeys(), consoleApi.aliases()])
  const orders = await Promise.all(aliases.map(({ alias }) => consoleApi.fallbacks(alias)))
  const now = ({ provider, model }: Target): ModelNow => {
    const id = `${provider}/${model}`
    const isKeyless = needsKey(provider) && !keys.some((key) => key.provider === provider)
    return { id, provider, model, state: isKeyless ? '키 없음' : (states.find((s) => s.model === id)?.state ?? '확인 안 됨') }
  }
  return {
    models: models.filter((m) => m.is_enabled).map(now),
    routes: aliases.map((alias, i) => ({ alias: alias.alias, models: [alias, ...(orders[i].find((order) => !order.task_name)?.models ?? [])].map(now) })),
  }
}

/** 상태는 저절로 바뀌므로 화면이 열려 있는 동안 5초마다 다시 읽는다 */
function useStatus(): Loading<Status> {
  const loaded = useLoad(load)
  const { retry } = loaded
  useEffect(() => {
    const timer = setInterval(() => !document.hidden && retry(), 5000)
    return () => clearInterval(timer)
  }, [])
  return loaded
}

const isStopped = ({ state }: ModelNow) => ['중단', '키 없음', '확인 안 됨'].includes(state)
/** 지금 질문을 가장 많이 받는 모델. 멈추지 않은 첫 모델이고, 돌아오는 중인 모델보다 평소인 모델이 먼저다 */
const answering = ({ models }: Route) => models.find((m) => m.state === '평소') ?? models.find((m) => !isStopped(m))

function look(state: State) {
  if (state === '평소') return { kind: 'ok', label: '정상', icon: CircleCheck }
  if (state === '중단') return { kind: 'stop', label: '멈춤', icon: CircleX }
  if (state === '키 없음') return { kind: 'stop', label: '공급사 키 없음', icon: KeyRound }
  if (state === '확인 안 됨') return { kind: 'stop', label: state, icon: CircleX }
  return { kind: 'back', label: state.replace('복귀 중', '돌아오는 중'), icon: RotateCw }
}

function StateLabel({ state }: { state: State }) {
  const { kind, label, icon: Icon } = look(state)
  return (
    <span className={`ai-state ${kind}`}>
      <Icon size={14} aria-hidden />
      {label}
    </span>
  )
}

/** 가장 급한 상황 하나를 한 문장으로 말한다 */
function summary({ models, routes }: Status) {
  const dead = routes.filter((route) => !answering(route))
  if (dead.length > 0) return { kind: 'stop', icon: CircleX, text: `${dead.map((r) => r.alias).join(', ')}에 사용할 수 있는 모델이 없어요` }
  const stopped = models.filter((m) => m.state === '중단')
  if (stopped.length > 0) {
    const isReplaced = routes.some((route) => route.models[0].state === '중단')
    return { kind: 'back', icon: TriangleAlert, text: `${stopped.map((m) => m.model).join(', ')} 멈춤. ${isReplaced ? '대체 모델로 전환됐어요' : '연결 모델로 쓰는 별칭은 없어요'}` }
  }
  const back = models.filter((m) => m.state.startsWith('복귀'))
  if (back.length > 0) return { kind: 'back', icon: RotateCw, text: `${back.map((m) => m.model).join(', ')} 모델이 돌아오고 있어요` }
  return { kind: 'ok', icon: CircleCheck, text: '멈춘 모델이 없어요' }
}

function Headline({ status }: { status: Status }) {
  const { kind, icon: Icon, text } = summary(status)
  return (
    <h2 className={`ai-headline ${kind}`} role="status">
      <Icon size={20} aria-hidden />
      {text}
    </h2>
  )
}

/** 홈에 보여주는 요약. 별칭마다 질문이 가는 순서를 한 줄로 보여준다 */
export function AiStatusCard() {
  const loaded = useStatus()
  const { data } = loaded
  return (
    <section className="card">
      <div className="card-head">
        {data ? <Headline status={data} /> : <h2>AI 상태</h2>}
        <a className="fixed" href={pageLink(STATUS_PAGE)}>
          모델 상태 보기
        </a>
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      <ul className="rows">
        {data?.routes.map((route) => (
          <li key={route.alias} className="model-line">
            <span className="muted">{route.alias}</span>
            <ol>
              {route.models.map((m) => {
                const isAnswering = m === answering(route)
                const { kind, label } = look(m.state)
                return (
                  <li key={m.id} className={isAnswering ? 'answering' : ''}>
                    <b>{m.model}</b>
                    <span className={`small ${kind}`}>{kind !== 'ok' ? label : isAnswering ? '사용 중' : '대기'}</span>
                  </li>
                )
              })}
            </ol>
          </li>
        ))}
      </ul>
    </section>
  )
}

export function AiStatusPage() {
  const loaded = useStatus()
  const { data } = loaded
  return (
    <>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && (
        <>
          <section className="card ai-card">
            <Headline status={data} />
            <p className="muted ai-note">왼쪽이 연결 모델이에요. 멈추면 다음 대체 모델이 답해요. 5초마다 새로 확인해요.</p>
            <div className="ai-routes">
              {data.routes.map((route) => (
                <section key={route.alias} aria-label={route.alias}>
                  <h3>{route.alias}</h3>
                  <ol>
                    {route.models.map((m) => (
                      <li key={m.id} className={`ai-box ${look(m.state).kind}${m === answering(route) ? ' answering' : ''}`}>
                        <span>
                          <b>{m.model}</b>
                          <StateLabel state={m.state} />
                        </span>
                        <span className="small muted">{m === answering(route) ? '현재 사용 중' : m.provider}</span>
                      </li>
                    ))}
                  </ol>
                </section>
              ))}
            </div>
          </section>
          <section className="card">
            <h2>모델별 상태</h2>
            <p className="muted">최근 1분에 10번 이상 불러 절반 넘게 실패하면 멈춰요. 요청이 적은 모델은 문제가 있어도 정상으로 보일 수 있어요.</p>
            <ul className="rows">
              {data.models.map((m) => (
                <li key={m.id} className="ai-row">
                  <span>{m.model}</span>
                  <span className="muted">{m.provider}</span>
                  <StateLabel state={m.state} />
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </>
  )
}
