import { CircleCheck, CircleX, RotateCw, TriangleAlert } from 'lucide-react'
import { answering, CASE, CASES, type Model, MODELS, type ModelState, type Route } from './aiExample'
import { pageLink } from './menu'
import { backupsOf, BASE_ID } from './policyExample'
import { store } from './policyStore'

/** 별칭마다 모델을 쓰는 순서. 연결 모델은 모델 별칭 화면에서, 예비 모델은 기본 정책에서 정한 값이다 */
function routesNow(): Route[] {
  const base = store.applied.policies.find(({ id }) => id === BASE_ID)!
  return store.aliases.map((alias) => ({ alias: alias.name, models: [alias.model, ...backupsOf(base, alias)].map((name) => MODELS.find((m) => m.name === name)!) }))
}

function look(state: ModelState) {
  if (state === '평소') return { kind: 'ok', label: '정상', icon: CircleCheck }
  if (state === '중단') return { kind: 'stop', label: '멈춤', icon: CircleX }
  return { kind: 'back', label: state.replace('복귀 중', '돌아오는 중'), icon: RotateCw }
}

function State({ state }: { state: ModelState }) {
  const { kind, label, icon: Icon } = look(state)
  return (
    <span className={`ai-state ${kind}`}>
      <Icon size={14} aria-hidden />
      {label}
    </span>
  )
}

/** 가장 급한 상황 하나를 한 문장으로 말한다 */
function summary() {
  const routes = routesNow()
  const dead = routes.filter((route) => !answering(route))
  if (dead.length > 0) return { kind: 'stop', icon: CircleX, text: `${dead.map((r) => r.alias).join(', ')}에 사용할 수 있는 모델이 없어요` }
  const stopped = MODELS.filter((m) => m.state === '중단')
  if (stopped.length > 0) {
    const isReplaced = routes.some((route) => stopped.includes(route.models[0]))
    return { kind: 'back', icon: TriangleAlert, text: `${stopped.map((m) => m.name).join(', ')} 멈춤. ${isReplaced ? '예비 모델로 전환됐어요' : '원래 모델은 정상이에요'}` }
  }
  const back = MODELS.filter((m) => m.state !== '평소')
  if (back.length > 0) return { kind: 'back', icon: RotateCw, text: `${back.map((m) => m.name).join(', ')} 모델이 돌아오고 있어요` }
  return { kind: 'ok', icon: CircleCheck, text: '모든 AI가 정상이에요' }
}

function Headline() {
  const { kind, icon: Icon, text } = summary()
  return (
    <h2 className={`ai-headline ${kind}`}>
      <Icon size={20} aria-hidden />
      {text}
    </h2>
  )
}

function Box({ model, isAnswering }: { model: Model; isAnswering: boolean }) {
  return (
    <li className={`ai-box ${look(model.state).kind}${isAnswering ? ' answering' : ''}`}>
      <span>
        <b>{model.name}</b>
        <State state={model.state} />
      </span>
      <span className="small muted">{isAnswering ? '현재 사용 중' : model.provider}</span>
    </li>
  )
}

/** 질문이 가는 길. 왼쪽이 원래 모델이고 오른쪽으로 갈수록 예비 모델이다 */
function Routes({ routes }: { routes: Route[] }) {
  return (
    <div className="ai-routes">
      {routes.map((route) => (
        <section key={route.alias} aria-label={route.alias}>
          <h3>{route.alias}</h3>
          <ol>
            {route.models.map((model) => (
              <Box key={model.name} model={model} isAnswering={model === answering(route)} />
            ))}
          </ol>
        </section>
      ))}
    </div>
  )
}

/** 홈 맨 아래. 한 문장과, 이름마다 질문이 가는 순서를 한 줄로 보여준다 */
export function AiStatusCard() {
  return (
    <section className="card">
      <div className="card-head">
        <Headline />
        <a className="fixed" href={pageLink('AI 모델관리/AI 상태')}>
          모델 상태 보기
        </a>
      </div>
      <ul className="rows">
        {routesNow().map((route) => (
          <li key={route.alias} className="model-line">
            <span className="muted">{route.alias}</span>
            <ol>
              {route.models.map((model) => {
                const isAnswering = model === answering(route)
                const { kind, label } = look(model.state)
                return (
                  <li key={model.name} className={isAnswering ? 'answering' : ''}>
                    <b>{model.name}</b>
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
  return (
    <>
      <section className="card ai-card">
        <Headline />
        <p className="muted ai-note">앞의 모델이 멈추면 다음 예비 모델로 전환돼요.</p>
        <Routes routes={routesNow()} />
      </section>
      <section className="card">
        <h2>모델별 상태</h2>
        <ul className="rows">
          {MODELS.map((m) => (
            <li key={m.name} className="ai-row">
              <span>{m.name}</span>
              <span className="muted">{m.provider}</span>
              <State state={m.state} />
            </li>
          ))}
        </ul>
      </section>
      <div className="ai-cases" role="group" aria-label="예시 상황">
        <span className="muted">예시 상황 바꿔 보기</span>
        {CASES.map(({ id, label }) => (
          <a key={id} href={`?ai=${id}${location.hash}`} aria-current={id === CASE.id || undefined}>
            {label}
          </a>
        ))}
      </div>
    </>
  )
}
