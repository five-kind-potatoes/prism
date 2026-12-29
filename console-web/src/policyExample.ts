// 정책관리의 예시 값과 시험 질문. 아직 서버에 연결하지 않아서, 바꾼 값은 이 브라우저에만 남는다.
// 항목은 MVP(feat/mvp)의 콘솔 API와 같다. 팀 한도: PATCH /teams/{id}/limits, 키 한도: PATCH /teams/{id}/keys/{id}/limits,
// 별칭의 연결 모델: PUT /aliases/{alias}. 예비 모델은 MVP에서 별칭마다 하나(PUT /aliases/{alias}/fallbacks)이고, 여기서는 정책마다 정한다.
// 개인정보 검사는 MVP와 다르다. MVP는 이메일을 뺀 네 가지를 모든 요청에 고정해서 검사하고, 여기서는 정책마다 불러온다. 금지어도 MVP에 없다.
import { MODELS, ROUTES } from './aiExample'
import { addDays, today } from './format'
import { type InfoKind, maskInfo } from './findNumbers'

export type OnLimit = 'block' | 'downgrade' | 'notify'
/** 서비스에 발급한 Prism 키. 칸은 MVP의 api_keys와 같고, 원문은 어디에도 저장하지 않는다 */
export type PrismKey = {
  id: number
  team: string
  service: string
  prefix: string
  /** 쓸 수 있는 모델 별칭. null이면 모두 */
  aliases: string[] | null
  created: string
  /** 이때부터 거절한다 */
  expires: string
  revoked?: string
  /** 이 키만의 분당 한도. 없으면 팀 정책의 키 한도를 쓴다 */
  limits?: { requests: number; tokens: number }
  /** 새 키로 교체한 때. expires까지는 새 키와 함께 동작한다 */
  replaced?: string
}
export const EVERYONE = '모든 팀'
/** 정책 하나. target은 "모든 팀"이나 팀 이름이다 */
export type Policy = {
  id: number
  name: string
  target: string
  isOn: boolean
  guards: Guards
  keyRequestsPerMinute: number
  keyTokensPerMinute: number
  onLimit: OnLimit
  lowCostAlias: string
  /** 불러온 별칭마다 예비 모델을 쓰는 순서. 불러오지 않은 별칭으로 온 요청은 거절한다 */
  models: Record<string, string[]>
  /** 직원에게 답한 모델 이름을 보인다 */
  showModel: boolean
  requestsPerMinute: number
  tokensPerMinute: number
}
export type Settings = { policies: Policy[] }
/** 서비스가 부르는 이름과 연결된 모델. 모든 정책이 함께 쓴다 */
export type Alias = { name: string; model: string }
export const FIRST_ALIASES: Alias[] = ROUTES.map(({ alias, models }) => ({ name: alias, model: models[0].name }))

export const MODEL_NAMES = MODELS.map(({ name }) => name)
export const providerOf = (model: string) => MODELS.find(({ name }) => name === model)?.provider
/** 이 정책에서 쓰는 예비 모델. 나중에 연결 모델이 된 것은 뺀다 */
export const backupsOf = ({ models }: Policy, { name, model }: Alias) => (models[name] ?? []).filter((backup) => backup !== model)
export const ON_LIMIT: Record<OnLimit, [label: string, note: string]> = {
  block: ['차단', '새 요청을 받지 않아요. 예산을 넘지 않아요.'],
  downgrade: ['저비용 모델로 전환', '서비스는 유지되지만 예산을 넘을 수 있어요.'],
  notify: ['알림만', '요청을 그대로 처리해서 예산을 넘을 수 있어요.'],
}
export type GuardAction = 'block' | 'mask'
export const GUARD_ACTIONS: Record<GuardAction, string> = { block: '차단', mask: '마스킹' }
/** 정책이 불러온 가드레일과, 찾았을 때의 처리. 불러오지 않은 종류는 검사하지 않는다 */
export type Guards = Partial<Record<string, GuardAction>>
/** 관리자가 만든 금지어 가드레일. 이름을 바꿔도 불러온 정책이 이어지게 id로 가리킨다 */
export type WordGuard = { id: string; name: string; words: string[]; action: GuardAction }
/** 불러올 수 있는 가드레일. action은 불러올 때의 처리이고, 정책에서 바꿀 수 있다 */
export type Guardrail = { id: string; name: string; example: string; how: string; action: GuardAction; own?: WordGuard }
const info = (kind: InfoKind, example: string, how: string, action: GuardAction): Guardrail => ({ id: kind, name: kind, example, how, action })
/** 처음부터 있는 가드레일. 찾는 규칙이 코드에 있어서 고치거나 지울 수 없다 */
export const GUARDRAILS: Guardrail[] = [
  info('주민등록번호', '900101-1234567', '숫자 13자리와 생년월일 확인', 'block'),
  info('카드번호', '4111-1111-1111-1111', '숫자 15~16자리와 카드번호 검산', 'block'),
  info('전화번호', '010-1234-5678', '휴대전화와 지역 번호 모양', 'mask'),
  info('계좌번호', '110-123-456789', '숫자 모양과 주변 단어', 'mask'),
  info('이메일', 'hong@example.com', '이메일 주소 모양', 'mask'),
]

export const TEAMS = ['개발팀', '마케팅팀']
/** 발급 기간은 모두 90일이다 */
const key = (id: number, team: string, service: string, prefix: string, expires: string, more: Partial<PrismKey> = {}): PrismKey => ({ id, team, service, prefix, aliases: null, created: addDays(expires, -90), expires, ...more })
export const FIRST_KEYS: PrismKey[] = [
  key(1, '개발팀', '연차 챗봇', 'prism-Qm7xT2', '2027-03-12'),
  key(2, '개발팀', '코드 리뷰', 'prism-b2KdW5', '2027-02-20'),
  key(3, '개발팀', '회의록 정리', 'prism-V9peJ1', '2027-03-12'),
  key(4, '마케팅팀', '고객 문의 답변', 'prism-t4HsY8', '2027-03-05'),
  key(5, '마케팅팀', '계약서 요약', 'prism-Lc8wF3', addDays(today(), 3)), // 홈의 만료 예정 예시
  key(6, '마케팅팀', '광고 문구 초안', 'prism-z6RaM4', '2027-03-05'),
  key(7, '마케팅팀', '시장 조사', 'prism-N3ufB7', '2027-02-11', { aliases: ['prism-fast'] }),
  key(8, '개발팀', '사내 위키 검색', 'prism-Hd5vK9', '2026-12-18'),
  key(9, '마케팅팀', '광고 문구 초안', 'prism-r8YcE2', '2027-02-27', { revoked: '2026-12-05' }),
]
export type KeyState = '사용 중' | '교체됨' | '만료됨' | '폐기됨'
/** 보는 순서까지 MVP의 GET /teams/{id}/keys와 같다 */
export function keyState({ revoked, expires, replaced }: PrismKey): KeyState {
  if (revoked) return '폐기됨'
  if (Date.parse(expires) <= Date.now()) return '만료됨'
  return replaced ? '교체됨' : '사용 중'
}
export const isWorking = (key: PrismKey) => ['사용 중', '교체됨'].includes(keyState(key))
export const teamsOf = ({ target }: Policy) => (target === EVERYONE ? TEAMS : [target])

/** 다른 정책이 없는 팀에 적용된다. 그래서 끄거나 지우거나 대상을 바꿀 수 없다 */
export const BASE_ID = 1
const base: Policy = {
  id: BASE_ID, name: '기본 정책', target: EVERYONE, isOn: true,
  guards: { 주민등록번호: 'block', 카드번호: 'block', 전화번호: 'mask', 계좌번호: 'mask' }, keyRequestsPerMinute: 100, keyTokensPerMinute: 300_000,
  onLimit: 'block', lowCostAlias: 'prism-fast', requestsPerMinute: 300, tokensPerMinute: 1_000_000,
  models: Object.fromEntries(ROUTES.map(({ alias, models }) => [alias, models.slice(1).map(({ name }) => name)])), showModel: true,
}
export const FIRST_SETTINGS: Settings = {
  policies: [
    base,
    { ...base, id: 2, name: '마케팅팀 비용 절감', target: '마케팅팀', onLimit: 'downgrade', requestsPerMinute: 200, tokensPerMinute: 600_000 },
    { ...base, id: 3, name: '개발팀 집중 개발 기간', target: '개발팀', isOn: false, onLimit: 'notify', keyRequestsPerMinute: 300, requestsPerMinute: 900, tokensPerMinute: 3_000_000 },
  ],
}

export type Question = { team: string; text: string; service: string; alias: string; isOverBudget: boolean; isDown: boolean }
export type TestStep = { name: string; state: 'pass' | 'changed' | 'stopped'; text: string }

/** 이 정책을 켰다고 치고, 질문 하나가 단계를 지나는 모습을 본다. 순서는 게이트웨이의 chat.go와 같고, 막히면 거기서 멈춘다 */
export function tryPolicy(policy: Policy, aliases: Alias[], guardrails: Guardrail[], keys: PrismKey[], q: Question): { steps: TestStep[]; sent: string | null; answeredBy?: string } {
  const { guards, onLimit, lowCostAlias, models } = policy
  const key = keys.find(({ team, service }) => team === q.team && service === q.service)
  if (!key) return { steps: [{ name: '사용자 확인', state: 'stopped', text: `${q.team}에 사용할 수 있는 Prism 키 없음` }], sent: null }
  const steps: TestStep[] = [{ name: '사용자 확인', state: 'pass', text: `${q.team}의 "${q.service}" 키로 확인` }]
  const add = (name: string, state: TestStep['state'], text: string) => steps.push({ name, state, text })

  const loaded = guardrails.filter(({ id }) => guards[id])
  const { counts, masked } = maskInfo(q.text, loaded.map(({ id }) => id), loaded.flatMap(({ own }) => own ?? []))
  const found = loaded.filter(({ id }) => counts[id])
  const list = (items: typeof found) => items.map(({ id, name }) => `${name} ${counts[id]}건`).join(', ')
  const blocked = found.filter(({ id }) => guards[id] === 'block')
  if (blocked.length > 0) {
    add('개인정보 검사', 'stopped', `${list(blocked)} 탐지, 요청 차단`)
    return { steps, sent: null }
  }
  if (found.length > 0) add('개인정보 검사', 'changed', `${list(found)} 마스킹`)
  else add('개인정보 검사', 'pass', Object.keys(guards).length > 0 ? '탐지된 항목 없음' : '불러온 가드레일이 없어 검사하지 않음')

  if (!models[q.alias]) {
    add('모델 권한', 'stopped', `이 정책에 불러오지 않은 별칭: ${q.alias}`)
    return { steps, sent: null }
  }
  if (key.aliases && !key.aliases.includes(q.alias)) {
    add('모델 권한', 'stopped', `이 키에 허용되지 않은 모델: ${q.alias}`)
    return { steps, sent: null }
  }
  add('모델 권한', 'pass', `${q.alias} 사용 가능`)

  if (q.isOverBudget && onLimit === 'block') {
    add('예산·호출 한도', 'stopped', '예산 한도 초과, 요청 차단')
    return { steps, sent: null }
  }
  const alias = q.isOverBudget && onLimit === 'downgrade' ? lowCostAlias : q.alias
  const target = aliases.find(({ name }) => name === alias && models[name])
  if (!target) {
    add('예산·호출 한도', 'stopped', '예산 한도 초과, 전환할 저비용 모델이 없어 요청 차단')
    return { steps, sent: null }
  }
  if (!q.isOverBudget) add('예산·호출 한도', 'pass', '한도 이내')
  else add('예산·호출 한도', 'changed', onLimit === 'downgrade' && alias !== q.alias ? `예산 한도 초과, ${alias}로 전환` : '예산 한도 초과, 그대로 처리')

  const main = target.model
  const backup = backupsOf(policy, target)[0]
  if (!q.isDown) add('AI 호출', 'pass', `${main} 응답`)
  else if (backup) add('AI 호출', 'changed', `${main} 장애, 예비 모델 ${backup} 응답`)
  else add('AI 호출', 'stopped', `${main} 장애, 예비 모델이 없어 응답 실패`)
  return { steps, sent: masked, answeredBy: q.isDown ? backup : main }
}
