import type { BuiltIn, GuardrailItem, SavedGuardrail } from './consoleApi'

// 가드레일의 찾는 규칙과 문장 시험. 가드레일은 콘솔 API에 저장하고, 정책과 AI 추천만 예시다.
// 실제 질문은 아직 게이트웨이(gateway-api)가 이 설정과 상관없이 검사한다.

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
  re?: RegExp
  check?: (v: string) => boolean
  act: Act
  skip: string
  msg: string
  week: number
}
/** 이름을 붙인 묶음. use는 이 묶음을 켠 정책이다 */
export type Guard = { id: number; name: string; version: number; items: Item[]; use: Record<string, boolean> }
const digits = (v: string) => v.replace(/\D/g, '')
const luhn = (v: string) =>
  [...digits(v)].reverse().reduce((s, c, i) => {
    const n = +c * (i % 2 ? 2 : 1)
    return s + (n > 9 ? n - 9 : n)
  }, 0) %
    10 ===
  0
// 번호 사이에 올 수 있는 구분 기호
const G = '(?: ?[-.] ?| )?'
// 더 긴 번호의 일부는 찾지 않게 앞뒤를 본다
const L = '(?<![0-9A-Za-z-])',
  R = '(?![0-9A-Za-z]|-[0-9])'
const re = (s: string) => new RegExp(L + s + R, 'g')
const built = (id: BuiltIn, name: string, body: string, r: RegExp, act: Act, check?: Item['check']): Item => ({
  id,
  name,
  built: id,
  how: 'shape',
  body,
  re: r,
  check,
  act,
  skip: '',
  msg: `${name} 삭제 후 다시 질문`,
  week: 0,
})
export const READY: Item[] = [
  built('rrn', '주민등록번호', '900101-1234567', re(`\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])${G}[1-8]\\d{6}`), 'block'),
  built('card', '카드번호', '4111-1111-1111-1111', re(`[2-69]\\d{3}(?:${G}\\d{4}){3}`), 'block', luhn),
  built('key', '비밀 키', 'sk-proj-a1B2c3D4e5F6g7H8', /sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36}/g, 'block'),
  built('phone', '전화번호', '010-1234-5678', re(`(?:01[016789]|02|0[3-6][1-5]|070)${G}\\d{3,4}${G}\\d{4}`), 'mask'),
  built('email', '이메일', 'hong@example.com', /[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g, 'mask'),
  built('account', '계좌번호', '110-123-456789', re('(?!01[016789]-)\\d{3,6}-\\d{2,6}-\\d{4,8}'), 'mask'),
  built('passport', '여권번호', 'M123A4567', re('[MSRODG]\\d{3}[0-9A-Z]\\d{4}'), 'block'),
  built('license', '운전면허번호', '11-12-123456-01', re('\\d{2}-\\d{2}-\\d{6}-\\d{2}'), 'block'),
]
/** 어느 정책이 켰는지는 예시다. 처음부터 있는 개인정보(1)와 회사 기밀(2)만 쓰는 것으로 둔다 */
const USED_BY: Record<number, string[]> = { 1: ['base', 'mkt', 'sales'], 2: ['base', 'sales'] }
/** 서버의 목록 값은 화면에서 쉼표로 이은 글로 다룬다 */
export const guardOf = ({ id, name, version, items }: SavedGuardrail): Guard => ({
  id,
  name,
  version,
  use: Object.fromEntries((USED_BY[id] ?? []).map((policy) => [policy, true])),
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
/** 예시와 같은 모양을 찾는 식. 숫자와 영문은 글자 수만 본다 */
const shapeRule = (examples: string) =>
  re(
    `(?:${listOf(examples)
      .map((ex) =>
        parts(ex)
          .map((p) => (/^\d/.test(p) ? `\\d{${p.length}}` : /^[A-Za-z]/.test(p) ? `[A-Za-z]{${p.length}}` : plain(p)))
          .join(''),
      )
      .join('|')})`,
  )
function regexOf(g: Item): RegExp | null {
  if (g.re) return new RegExp(g.re.source, 'g')
  if (g.how === 'ai' || !listOf(g.body).length) return null
  if (g.how === 'regex') return new RegExp(g.body, 'g')
  if (g.how === 'word') {
    const words = listOf(g.body).sort((a, b) => b.length - a.length)
    return new RegExp(words.map(plain).join('|'), 'gi')
  }
  return shapeRule(g.body)
}
/** 실제로 찾는 식. AI 판단에는 없다 */
export const ruleOf = (g: Item) => [regexOf(g), g.more ? shapeRule(g.more) : null].flatMap((r) => (r ? [r.source] : [])).join('\n')
export type Hit = { item: Item; act: Act; start: number; end: number }
export function find(g: Item, text: string): Hit[] {
  let r: RegExp | null = null
  try {
    r = regexOf(g)
  } catch {
    return []
  }
  if (!r) return []
  const skips = listOf(g.skip).flatMap((w) => [...text.matchAll(new RegExp(plain(w), 'gi'))].map((m) => [m.index, m.index + w.length]))
  const own = [...text.matchAll(r)].filter((m) => m[0] && (!g.check || g.check(m[0])))
  const more = g.more ? [...text.matchAll(shapeRule(g.more))] : []
  return [...own, ...more]
    .map((m) => ({ item: g, act: g.act, start: m.index, end: m.index + m[0].length }))
    .filter((h) => !skips.some(([a, b]) => a <= h.start && h.end <= b))
}
/** 가드레일 하나로 문장을 검사한다. 겹치면 막기, 가리기, 기록만 순으로 고른다 */
export function run({ items }: Guard, text: string) {
  const hits: Hit[] = []
  for (const act of ['block', 'mask', 'log'] as Act[])
    for (const item of items.filter((x) => x.act === act))
      for (const h of find(item, text)) if (!hits.some((o) => o.start < h.end && h.start < o.end)) hits.push(h)
  hits.sort((a, b) => a.start - b.start)
  const count: Record<string, number> = {}
  let sent = '',
    at = 0
  for (const h of hits) {
    if (h.act !== 'mask') continue
    count[h.item.name] = (count[h.item.name] ?? 0) + 1
    sent += text.slice(at, h.start) + `[${h.item.name}_${count[h.item.name]}]`
    at = h.end
  }
  return {
    hits,
    sent: sent + text.slice(at),
    result: hits.some((h) => h.act === 'block') ? 'block' : hits.some((h) => h.act === 'mask') ? 'mask' : 'pass',
    ai: items.filter(({ how }) => how === 'ai'),
  }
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
  if (g.how === 'regex' && /\(\?<?[=!]|\\[1-9]|\\k</.test(g.body)) return '앞뒤 확인 (?=)과 역참조 \\1은 사용 불가'
  if (g.how === 'regex')
    try {
      if (new RegExp(g.body).test('')) return '빈 글도 찾는 정규식'
    } catch {
      return '정규식 오류'
    }
  if (g.how === 'ai' && g.body.trim().length < 8) return '기준을 8자 이상 입력'
  return ''
}

/** AI 자동추천 흉내. 실제로는 판단 모델이 항목 이름을 보고 쓴다 */
const TIPS: [RegExp, body: string, skip: string, msg: string][] = [
  [/채용|합격|면접/, '지원자의 합격 여부, 면접 점수, 평가 내용을 묻거나 적은 질문', '채용 공고 작성, 면접 질문 만들기', '채용 결과는 인사팀에 문의'],
  [/연봉|급여|임금|성과급/, '특정 직원의 연봉, 급여, 성과급 금액을 묻거나 적은 질문', '급여 제도 설명, 세금 계산 방법', '급여 내용은 인사팀에 문의'],
  [/인수|합병|투자/, '발표하지 않은 인수, 합병, 투자 계획을 묻거나 적은 질문', '이미 보도된 내용', '미발표 계획 삭제 후 다시 질문'],
]
export function suggest(name: string) {
  const n = name.trim(),
    tip = TIPS.find(([re]) => re.test(n))
  return tip
    ? { body: tip[1], skip: tip[2], msg: tip[3] }
    : { body: `외부에 공개하지 않은 ${n} 관련 내용을 묻거나 적은 질문`, skip: '이미 공개된 내용, 일반적인 설명', msg: `${n} 관련 내용 삭제 후 다시 질문` }
}
