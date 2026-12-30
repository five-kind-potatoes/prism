import type { BuiltIn, GuardrailItem, SavedGuardrail } from './consoleApi'

// 가드레일 화면이 쓰는 값과 입력 확인. 가드레일은 콘솔 API에 저장하고, 질문은 게이트웨이(gateway-api)가 검사한다. 정책만 예시다.

export type Act = 'block' | 'mask' | 'log'
export const ACTS: Record<Act, string> = { block: '막기', mask: '가리기', log: '기록만' }
export type How = 'shape' | 'word' | 'regex' | 'ai'
export const HOWS: Record<How, [name: string, example: string]> = {
  shape: ['번호 모양', '예: AB-12345'],
  word: ['단어 목록', '예: 한빛상사'],
  regex: ['정규식', '예: PRJ-[0-9]{4}'],
  ai: ['AI 판단', '예: 채용 합격 여부를 묻는 질문'],
}
export type Policy = { id: string; name: string; teams: string[] }
/** 정책 화면이 생기기 전까지 쓰는 예시 */
export const POLICIES: Policy[] = [
  { id: 'base', name: '기본 정책', teams: ['개발팀', '인사팀', '재무팀', '총무팀', '고객지원팀'] },
  { id: 'mkt', name: '마케팅팀 정책', teams: ['마케팅팀'] },
  { id: 'sales', name: '영업팀 정책', teams: ['영업팀'] },
]
/** 가드레일 안의 항목 하나 */
export type Item = {
  id: string
  name: string
  /** 기본 제공 항목의 종류. 직접 만든 항목에는 없다 */
  built?: BuiltIn
  how: How
  body: string
  /** 기본 제공 항목에 관리자가 더한 번호 예시 */
  more?: string
  /** 기본 제공 항목이 찾는 규칙의 설명 */
  rule?: string
  act: Act
  skip: string
  msg: string
  week: number
}
/** 이름을 붙인 묶음. use는 이 묶음을 켠 정책이다 */
export type Guard = { id: number; name: string; version: number; items: Item[]; use: Record<string, boolean> }
const built = (id: BuiltIn, name: string, body: string, rule: string, act: Act): Item => ({
  id,
  name,
  built: id,
  how: 'shape',
  body,
  rule,
  act,
  skip: '',
  msg: `${name} 삭제 후 다시 질문`,
  week: 0,
})
/** 기본 제공 항목. 찾는 코드는 게이트웨이(numbers.go, keys.go, sensitive.go)에 있다 */
export const READY: Item[] = [
  built('rrn', '주민등록번호', '900101-1234567', '생년월일 6자리 + 7자리. 900101[-]1234567처럼 사이에 기호를 끼워도 찾음', 'block'),
  built('card', '카드번호', '4111-1111-1111-1111', '15~16자리 중 카드번호 검증식을 통과한 번호. 사이에 기호를 끼워도 찾음', 'block'),
  built('key', '비밀 키', 'sk-proj-a1B2c3D4e5F6…', 'OpenAI, Anthropic, AWS, GitHub, Google, Prism 키의 앞부분과 길이', 'block'),
  built('phone', '전화번호', '010-1234-5678', '휴대전화, 지역번호, 070, +82로 시작하는 번호. 휴대전화는 사이에 기호를 끼워도 찾음', 'mask'),
  built('email', '이메일', 'hong@example.com', '아이디@도메인', 'mask'),
  built('account', '계좌번호', '110-123-456789', '하이픈으로 나눈 11~14자리. 가까이에 은행이나 계좌 같은 단어가 있으면 하이픈이 없어도 찾음', 'mask'),
  built('passport', '여권번호', 'M123A4567', '영문 1자(M, S, R, O, D, G) + 8자리', 'block'),
  built('license', '운전면허번호', '11-12-123456-01', '숫자 2-2-6-2자리', 'block'),
]
/** 서버의 목록 값은 화면에서 쉼표로 이은 글로 다룬다 */
export const guardOf = ({ id, name, version, items }: SavedGuardrail): Guard => ({
  id,
  name,
  version,
  use: Object.fromEntries(POLICIES.map((policy) => [policy.id, true])), // 정책 화면이 생기기 전에는 모든 팀에 적용한다
  items: items.map((i) => {
    const ready = READY.find((r) => r.id === i.built_in)
    return {
      ...ready,
      id: String(i.id),
      name: i.name,
      built: i.built_in ?? undefined,
      how: i.method,
      body: ready?.body ?? i.find_values.join(', '),
      more: i.extra_examples.join(', '),
      act: i.action,
      skip: i.skip_values.join(', '),
      msg: i.message,
      week: i.week,
    }
  }),
})
/** 화면에서 새로 만든 항목의 id는 숫자가 아니다. 서버가 저장할 때 번호를 붙인다 */
export const itemBody = (i: Item): GuardrailItem => ({
  id: /^\d+$/.test(i.id) ? Number(i.id) : null,
  name: i.name,
  built_in: i.built ?? null,
  method: i.how,
  find_values: i.built ? [] : i.how === 'word' || i.how === 'shape' ? listOf(i.body) : [i.body.trim()],
  extra_examples: listOf(i.more ?? ''),
  skip_values: listOf(i.skip),
  action: i.act,
  message: i.msg,
})
export const listOf = (s: string) =>
  s
    .split(/[,\n]/)
    .map((w) => w.trim())
    .filter(Boolean)
const plain = (w: string) => w.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')
const parts = (ex: string) => ex.trim().match(/[0-9]+|[A-Za-z]+|[가-힣]+|[^0-9A-Za-z가-힣]+/g) ?? []
export const shapeText = (ex: string) =>
  parts(ex)
    .map((p) => (/^\d/.test(p) ? `숫자 ${p.length}자` : /^[A-Za-z]/.test(p) ? `영문 ${p.length}자` : p.trim() || '빈칸'))
    .join(' + ')
/** 실제로 찾는 규칙. 번호 모양은 게이트웨이가 만드는 정규식과 같다 */
export function ruleOf(g: Item) {
  const shapes = listOf((g.built ? g.more : g.body) ?? '').map((ex) =>
    parts(ex)
      .map((p) => (/^\d/.test(p) ? `[0-9]{${p.length}}` : /^[A-Za-z]/.test(p) ? `[A-Za-z]{${p.length}}` : plain(p)))
      .join(''),
  )
  return [g.rule, ...shapes].filter(Boolean).join('\n')
}
/** 고칠 내용의 문제. 없으면 빈 글 */
export function wrong(g: Item, others: Item[]): string {
  if (!g.name.trim()) return '이름 입력 필요'
  if (others.some((o) => o.id !== g.id && o.name === g.name.trim())) return '같은 이름 있음'
  if (!g.body.trim()) return '찾을 내용 입력 필요'
  if (g.built) return ''
  if (g.how === 'shape') {
    const bad = listOf(g.body).find((e) => !/\d/.test(e) || e.replace(/[^0-9A-Za-z]/g, '').length < 4)
    if (bad) return `숫자 포함 4자 이상 필요: ${bad}`
  }
  if (g.how === 'word') {
    const bad = listOf(g.body).find((e) => e.length < 2)
    if (bad) return `두 글자 이상 필요: ${bad}`
  }
  if (g.how === 'regex' && g.body.length > 500) return '정규식은 500자까지'
  // 게이트웨이의 Go 정규식에는 없는 기능이라 서버도 받지 않는다
  if (g.how === 'regex' && /\(\?(?![:i]|P<)|\(\?i(?!\))|\\[1-9kZN]|[*+?}]\+|\{\d*,?\d{4,}/.test(g.body))
    return '앞뒤 확인 (?=), 역참조 \\1, 1000번 이상 반복은 사용 불가'
  if (g.how === 'regex')
    try {
      // (?i)와 (?P<이름>은 자바스크립트에 없는 문법이라 빼고 확인한다. 나머지는 서버가 다시 본다
      if (new RegExp(g.body.replaceAll('(?i)', '').replaceAll('(?P<', '(?<')).test('')) return '빈 글도 찾는 정규식'
    } catch {
      return '정규식 오류'
    }
  if (g.how === 'ai' && g.body.trim().length < 8) return '기준을 8자 이상 입력'
  return ''
}
