// 정책을 바꾸는 규칙. 서버에 연결하면 이 파일은 API 호출로 바뀐다. 그때까지는 이 브라우저에만 저장한다.
// 규칙은 팀 브랜치 feat/model-routing-policy의 정책 API와 같다: 새 정책은 꺼진 채로 만들고, 한 대상에는 정책을 하나만 켠다.
import { type Alias, BASE_ID, EVERYONE, FIRST_ALIASES, FIRST_KEYS, FIRST_SETTINGS, type Guardrail, GUARDRAILS, isWorking, type Policy, type PrismKey, type Settings, type WordGuard } from './policyExample'

type Kept = { applied: Settings; saved: Settings; lastId: number; openId?: number; words?: WordGuard[]; aliases?: Alias[]; keys?: PrismKey[] }
const KEPT = 'prism-policies-1' // 저장하는 모양을 바꾸면 숫자를 올린다. 예전 값은 읽지 않는다

/** 별칭 불러오기를 만들기 전에 저장한 정책에는 처음 값을 채운다 */
function filled({ policies }: Settings): Settings {
  const { models, showModel } = FIRST_SETTINGS.policies[0]
  return { policies: policies.map((policy) => ({ ...policy, models: policy.models ?? models, showModel: policy.showModel ?? showModel })) }
}

function readKept(): Kept {
  try {
    const kept = localStorage.getItem(KEPT)
    if (kept) {
      const old = JSON.parse(kept) as Kept
      return { ...old, applied: filled(old.applied), saved: filled(old.saved) }
    }
  } catch {
    // 저장소를 쓸 수 없거나 값이 깨졌으면 예시 값으로 시작한다
  }
  return { applied: FIRST_SETTINGS, saved: FIRST_SETTINGS, lastId: Math.max(...FIRST_SETTINGS.policies.map(({ id }) => id)) }
}

const kept = readKept()
/** applied는 적용한 값, saved는 저장한 값, draft는 화면에서 고치는 중인 값이다. draft는 다른 화면에 다녀와도 남지만 새로고침하면 saved로 돌아간다 */
export const store = { ...kept, words: kept.words ?? [], aliases: kept.aliases ?? FIRST_ALIASES, keys: kept.keys ?? FIRST_KEYS, draft: kept.saved }

/** 저장하지 못하면 false를 돌려준다 */
function keep(): boolean {
  const { applied, saved, lastId, openId, words, aliases } = store
  const keys = store.keys === FIRST_KEYS ? undefined : store.keys // 예시의 만료일은 오늘을 기준으로 정하므로, 바꾸기 전에는 저장하지 않는다
  try {
    localStorage.setItem(KEPT, JSON.stringify({ applied, saved, lastId, openId, words, aliases, keys } satisfies Kept))
    return true
  } catch {
    return false
  }
}

/** 메뉴로 정책관리에 돌아왔을 때 다시 열 정책을 기억한다 */
export function rememberOpen(id: number) {
  store.openId = id
  keep()
}

export const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const find = (key: Key, id: number) => store[key].policies.find((p) => p.id === id)
export const isChanged = (id: number) => !isSame(find('applied', id), find('draft', id))
export const isUnsaved = (id: number) => !isSame(find('saved', id), find('draft', id))

type Key = 'applied' | 'saved' | 'draft'
const KEYS: Key[] = ['applied', 'saved', 'draft']
function setPolicies(key: Key, change: (policies: Policy[]) => Policy[]) {
  store[key] = { ...store[key], policies: change(store[key].policies) }
}

/** 꺼진 정책을 만들고 번호를 돌려준다. from이 있으면 그 설정을 복사하고, 없으면 가드레일과 별칭을 비워 둔다 */
export function addPolicy(from?: Policy): number {
  const start = from ? `${from.name} 사본` : '새 정책'
  const names = store.draft.policies.map(({ name }) => name)
  let name = start
  for (let n = 2; names.includes(name); n++) name = `${start} ${n}`
  const policy = { ...(from ?? { ...FIRST_SETTINGS.policies[0], guards: {}, models: {} }), id: ++store.lastId, name, isOn: false }
  for (const key of KEYS) setPolicies(key, (list) => [...list, policy])
  keep()
  return policy.id
}

export const editPolicy = (id: number, more: Partial<Policy>) => setPolicies('draft', (list) => list.map((p) => (p.id === id ? { ...p, ...more } : p)))

/** 적용하지 않고 고친 값만 저장한다 */
export function savePolicy(id: number): boolean {
  const policy = find('draft', id)!
  setPolicies('saved', (list) => list.map((p) => (p.id === id ? policy : p)))
  return keep()
}

/** 이 정책을 켜면 대신 꺼지는 정책 */
export const replacedBy = (policy: Policy) =>
  policy.isOn && policy.id !== BASE_ID ? store.applied.policies.find((p) => p.isOn && p.id !== policy.id && p.id !== BASE_ID && p.target === policy.target) : undefined

export function applyPolicy(policy: Policy): boolean {
  const old = replacedBy(policy)
  const turnOff = (p: Policy) => (p.id === old?.id ? { ...p, isOn: false } : p)
  setPolicies('applied', (list) => list.map((p) => (p.id === policy.id ? policy : turnOff(p))))
  setPolicies('saved', (list) => list.map(turnOff))
  setPolicies('draft', (list) => list.map(turnOff))
  return savePolicy(policy.id)
}

/** 목록에서 켜거나 끈다. 켤 때는 고쳐 둔 값까지 적용하고, 끌 때는 사용 여부만 바꾼다. */
export function switchPolicy(id: number, isOn: boolean) {
  const latest = { ...find('draft', id)!, isOn }
  const old = replacedBy(latest)
  for (const key of KEYS)
    setPolicies(key, (list) =>
      list.map((p) => {
        if (p.id === id) return isOn ? latest : { ...p, isOn }
        return p.id === old?.id ? { ...p, isOn: false } : p
      }),
    )
  keep()
}

/** 적용한 값으로 되돌린다. 저장해 둔 변경도 버린다 */
export function revertPolicy(id: number) {
  editPolicy(id, store.applied.policies.find((p) => p.id === id)!)
  savePolicy(id)
}

/** 사용 중인 정책을 삭제하면 대신 적용되는 정책. 사용 중이 아니면 없다 */
export function insteadOf(policy: Policy): Policy | undefined {
  const others = store.applied.policies.filter((p) => p.isOn && p.target === EVERYONE && p.id !== policy.id)
  return policy.isOn ? (others.find((p) => p.id !== BASE_ID) ?? others[0]) : undefined
}

/** 사용 중이면 끄고 삭제한다. 정책 API는 켜진 정책의 삭제를 거절하므로, 연결할 때 끄기와 삭제를 차례로 부른다 */
export function removePolicy(id: number) {
  for (const key of KEYS) setPolicies(key, (list) => list.filter((p) => p.id !== id))
  keep()
}

/** 이 팀에 지금 적용되는 정책. 팀 정책, 모든 팀 정책, 기본 정책 순서로 본다 */
export function policyOf(team: string): Policy {
  const on = store.applied.policies.filter((p) => p.isOn)
  return on.find((p) => p.target === team) ?? on.find((p) => p.target === EVERYONE && p.id !== BASE_ID) ?? on.find((p) => p.id === BASE_ID)!
}

/** 처음부터 있는 가드레일과 관리자가 만든 가드레일 */
export const allGuardrails = (): Guardrail[] => [
  ...GUARDRAILS,
  ...store.words.map((own) => ({ id: own.id, name: own.name, example: own.words.join(', '), how: `금지어 ${own.words.length}개와 일치`, action: own.action, own })),
]

/** 적용했거나 고치는 중인 값에서 이 가드레일을 불러온 정책 */
export const policiesUsing = (guardId: string) => store.applied.policies.filter(({ id }) => find('applied', id)?.guards[guardId] || find('draft', id)?.guards[guardId])

/** id가 없으면 새로 만든다. 고친 금지어는 불러온 정책에 바로 반영된다 */
export function saveWordGuard({ id, ...rest }: Omit<WordGuard, 'id'> & { id?: string }): boolean {
  if (id) store.words = store.words.map((word) => (word.id === id ? { id, ...rest } : word))
  else store.words = [...store.words, { id: `word-${++store.lastId}`, ...rest }]
  return keep()
}

/** 불러온 정책에서도 뺀다 */
export function removeWordGuard(guardId: string) {
  store.words = store.words.filter(({ id }) => id !== guardId)
  for (const key of KEYS) setPolicies(key, (list) => list.map((p) => ({ ...p, guards: Object.fromEntries(Object.entries(p.guards).filter(([id]) => id !== guardId)) })))
  keep()
}

/** 적용했거나 고치는 중인 값에서 이 별칭을 불러온 정책 */
export const aliasUsers = (name: string) => store.applied.policies.filter(({ id }) => KEYS.some((key) => find(key, id)?.models[name]))

/** 같은 이름이 있으면 연결 모델을 바꾼다. 불러온 정책에 바로 반영된다 */
export function saveAlias(alias: Alias): boolean {
  const isOld = store.aliases.some(({ name }) => name === alias.name)
  store.aliases = isOld ? store.aliases.map((old) => (old.name === alias.name ? alias : old)) : [...store.aliases, alias]
  return keep()
}

export function removeAlias(name: string) {
  store.aliases = store.aliases.filter((alias) => alias.name !== name)
  keep()
}

/** 이 팀이 지금 쓸 수 있는 키. 교체한 키도 만료 전까지는 동작한다 */
export const keysOf = (team: string) => store.keys.filter((key) => key.team === team && isWorking(key))
export const servicesOf = (team: string) => [...new Set(keysOf(team).map(({ service }) => service))]

/** 교체하거나 폐기하지 않은 키끼리는 한 팀에서 서비스 이름이 겹칠 수 없다. 만료된 키의 이름도 새로 발급하지 말고 교체해야 한다 */
export const hasKey = (team: string, service: string) => store.keys.some((key) => key.team === team && key.service === service && !key.revoked && !key.replaced)

const HOUR = 3_600_000
const later = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString()

/** 키를 발급하고 원문을 돌려준다. 원문은 저장하지 않으므로 이때만 볼 수 있다. 모양은 MVP와 같다: prism- 뒤에 무작위 32바이트 */
export function issueKey({ days, ...rest }: Pick<PrismKey, 'team' | 'service' | 'aliases' | 'limits'> & { days: number }): string {
  const secret = `prism-${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`
  store.keys = [...store.keys, { id: Math.max(...store.keys.map(({ id }) => id)) + 1, ...rest, prefix: secret.slice(0, 12), created: later(0), expires: later(days * 24) }]
  keep()
  return secret
}

const editKey = (id: number, change: (key: PrismKey) => Partial<PrismKey>) => (store.keys = store.keys.map((key) => (key.id === id ? { ...key, ...change(key) } : key)))

/** 같은 서비스, 별칭 제한, 분당 한도로 새 키를 발급한다. 이전 키는 overlapHours 동안 함께 동작하고, 원래 만료일이 더 빠르면 그때까지만 동작한다 */
export function rotateKey({ id, team, service, aliases, limits }: PrismKey, overlapHours: number, days: number): string {
  const end = later(overlapHours)
  editKey(id, ({ expires }) => ({ replaced: later(0), expires: Date.parse(expires) < Date.parse(end) ? expires : end }))
  return issueKey({ team, service, aliases, limits, days })
}

/** 다음 요청부터 바로 거절한다. 되돌릴 수 없다 */
export function revokeKey(id: number) {
  editKey(id, () => ({ revoked: later(0) }))
  keep()
}

/** 키에 적용되는 분당 한도. 따로 정하지 않은 키는 팀 정책의 키 한도를 쓴다 */
export function keyLimits({ team, limits }: Pick<PrismKey, 'team' | 'limits'>) {
  const { keyRequestsPerMinute, keyTokensPerMinute } = policyOf(team)
  return limits ?? { requests: keyRequestsPerMinute, tokens: keyTokensPerMinute }
}
