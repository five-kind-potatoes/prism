// AI 상태의 예시 값. 아직 서버에 연결하지 않았다.
// 모양은 MVP(feat/mvp)의 응답과 같다. 상태: 게이트웨이 GET /health/models, 순서: 콘솔 GET /aliases와 /aliases/{alias}/fallbacks
import type { Login } from './tempLogin'

export type ModelState = '평소' | '중단' | '복귀 중 10%' | '복귀 중 50%'
export type Model = { name: string; provider: string; state: ModelState }
/** 서비스가 부르는 이름 하나. models는 원래 모델과 예비 모델을 쓰는 순서대로 담는다 */
export type Route = { alias: string; models: Model[] }

/** 주소에 ?ai=이름을 붙이면 그 상황을 보여준다. 붙이지 않으면 첫 번째 상황이다 */
export const CASES: { id: string; label: string; states: Record<string, ModelState> }[] = [
  { id: 'one', label: '한 모델이 멈춤', states: { 'Claude Haiku 5.5': '중단' } },
  { id: 'back', label: '돌아오는 중', states: { 'Claude Haiku 5.5': '복귀 중 10%' } },
  { id: 'all', label: '예비까지 멈춤', states: { 'Claude Haiku 5.5': '중단', 'GPT-6 Luna': '중단' } },
  { id: 'ok', label: '모두 정상', states: {} },
]
export const CASE = CASES.find(({ id }) => id === new URLSearchParams(location.search).get('ai')) ?? CASES[0]

const model = (name: string, provider: string): Model => ({ name, provider, state: CASE.states[name] ?? '평소' })
const haiku = model('Claude Haiku 5.5', 'Anthropic')
const luna = model('GPT-6 Luna', 'OpenAI')
const opus = model('Claude Opus 5.6', 'Anthropic')
const sol = model('GPT-6.2 Sol', 'OpenAI')

export const MODELS = [haiku, luna, opus, sol]
export const ROUTES: Route[] = [
  { alias: 'prism-fast', models: [haiku, luna] },
  { alias: 'prism-smart', models: [opus, sol] },
]

/** 지금 질문을 가장 많이 받는 모델. 순서대로 보아 멈추지 않은 첫 모델이고, 조금씩 돌아오는 모델보다 평소인 모델이 먼저다 */
export const answering = ({ models }: Route) => models.find((m) => m.state === '평소') ?? models.find((m) => m.state !== '중단')

/** 팀장은 자기 팀의 요청만 본다. 관리자는 undefined이고 모두 본다 */
export const teamOf = (login: Login) => (login.role === 'admin' ? undefined : login.label.replace(/장$/, ''))
