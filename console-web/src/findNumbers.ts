// 글에서 개인정보 번호를 찾는다. MVP 게이트웨이의 gateway-api/numbers.go와 같은 규칙이다.
// 시험 질문에만 쓴다. 실제 요청은 게이트웨이가 검사한다.
type NumberKind = '주민등록번호' | '카드번호' | '전화번호' | '계좌번호'
export type InfoKind = NumberKind | '이메일'

// 이메일은 MVP에 없고, 팀 브랜치 feat/model-routing-policy의 guardrails.py와 같은 규칙이다
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,}/y

const H = '[-‐‑‒–—−]'
const SEP = '[ \\u00a0]?[-‐‑‒–—−.]?[ \\u00a0]?'
const RESIDENT = new RegExp(`^\\d{6}${SEP}[1-8]\\d{6}`)
const CARD = new RegExp(`^(?:3[47]\\d{2}${SEP}\\d{6}${SEP}\\d{5}|[2-69]\\d{3}${SEP}\\d{4}${SEP}\\d{4}${SEP}\\d{4})`)
const PHONE = new RegExp(
  `^(?:(?:01[016789]|050\\d|070|080|02|0[3-6][1-5])\\)?${SEP}\\d{3,4}${SEP}\\d{4}|` +
    `\\+?82${SEP}(?:\\(0\\)|0)?${SEP}(?:1[016789]|70|2|[3-6][1-5])\\)?${SEP}\\d{3,4}${SEP}\\d{4})`,
)
const ACCOUNT = new RegExp(`^\\d{2,6}(?:${H}\\d{1,8}){2,3}`)
const LOOSE_ACCOUNT = new RegExp(`^\\d{2,14}(?:${H}\\d{1,8}){0,3}`) // 근처에 계좌를 뜻하는 단어가 있을 때만 쓴다
const DATE = /^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:-|$)/
const ACCOUNT_WORDS = /계좌|입금|송금|이체|은행|뱅크|농협|수협|신협|새마을|우체국|신한|카뱅|케뱅|토스|kb|ibk|account|bank/i
const RESIDENT_WORDS = /주민|등록번호/

/** 앞 6자리가 지난 날짜이고, 뒷자리 첫 숫자가 나타내는 세기와 맞는지 본다 */
function isBirth(digits: string): boolean {
  const day = `${'3478'.includes(digits[6]) ? '20' : '19'}${digits.slice(0, 2)}-${digits.slice(2, 4)}-${digits.slice(4, 6)}`
  const time = Date.parse(day)
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(day) && time <= Date.now()
}

/** 카드번호의 마지막 자리가 앞자리로 계산한 값과 맞는지 본다 */
function isLuhn(digits: string): boolean {
  const sum = [...digits].reverse().reduce((total, digit, i) => {
    const n = Number(digit) * (i % 2 ? 2 : 1)
    return total + (n > 9 ? n - 9 : n)
  }, 0)
  return sum % 10 === 0
}

function numberAt(text: string, start: number): { kind: NumberKind; end: number } | null {
  const before = text.slice(0, start)
  if (!/[\d+]/.test(text[start]) || /\d/.test(before.match(/[0-9a-z]*$/i)![0])) return null // 더 긴 번호나 식별자의 일부다
  const near = before.slice(-20) + text.slice(start, start + 40)
  const find = (kind: NumberKind, pattern: RegExp, isValid: (number: string, digits: string) => boolean) => {
    const number = text.slice(start, start + 64).match(pattern)?.[0]
    if (!number) return null
    const after = text.slice(start + number.length)
    const digits = number.replace(/\D/g, '')
    const isDecimal = digits === number && (/\d\.$/.test(before) || /^\.\d/.test(after))
    if (/\d/.test(after.match(/^[0-9a-z]*/i)![0]) || isDecimal || !isValid(number, digits)) return null
    return { kind, end: start + number.length }
  }
  const isAccount = (shortest: number) => (number: string, digits: string) =>
    digits.length >= shortest && digits.length <= 14 && !/\d-$/.test(before) && !/^-\d/.test(text.slice(start + number.length)) && !DATE.test(number)
  const isRecentTime = (digits: string) => Math.abs(Date.now() - Number(digits)) < 366 * 86_400_000 // 밀리초로 적은 시각은 주민등록번호와 모양이 같다
  return (
    find('주민등록번호', RESIDENT, (number, digits) => isBirth(digits) && (digits !== number || !isRecentTime(digits) || RESIDENT_WORDS.test(near))) ??
    find('카드번호', CARD, (_, digits) => isLuhn(digits)) ??
    find('전화번호', PHONE, () => true) ??
    find('계좌번호', ACCOUNT, isAccount(11)) ??
    (ACCOUNT_WORDS.test(near) ? find('계좌번호', LOOSE_ACCOUNT, isAccount(10)) : null)
  )
}

function emailAt(text: string, start: number): { kind: InfoKind; end: number } | null {
  if (/[A-Za-z0-9._%+-]/.test(text[start - 1] ?? '')) return null
  EMAIL.lastIndex = start
  return EMAIL.test(text) ? { kind: '이메일', end: EMAIL.lastIndex } : null
}

/** 관리자가 넣은 금지어. 대소문자를 가리지 않고, 겹치면 긴 단어를 찾는다 */
export type BannedWords = { id: string; name: string; words: string[] }

function wordAt(text: string, start: number, banned: BannedWords[]): { kind: string; name: string; end: number } | null {
  let found: { kind: string; name: string; end: number } | null = null
  for (const { id, name, words } of banned)
    for (const word of words) {
      const end = start + word.length
      if (end > (found?.end ?? start) && text.slice(start, end).toLowerCase() === word.toLowerCase()) found = { kind: id, name, end }
    }
  return found
}

/** kinds에 있는 종류와 금지어만 찾는다. 종류별 개수와, 찾은 값을 [전화번호_1] 같은 이름표로 바꾼 글을 돌려준다. 같은 값은 한 번만 세고 같은 이름표를 쓴다 */
export function maskInfo(text: string, kinds: string[], banned: BannedWords[]): { counts: Record<string, number>; masked: string } {
  const counts: Record<string, number> = {}
  const labels = new Map<string, string>()
  let masked = ''
  let passedTo = 0 // 불러오지 않은 종류의 번호는 여기까지 지나간다. 그 안의 금지어는 찾는다
  for (let i = 0; i < text.length; ) {
    const info = i >= passedTo ? (emailAt(text, i) ?? numberAt(text, i)) : null
    if (info && !kinds.includes(info.kind)) passedTo = info.end
    const found = info && kinds.includes(info.kind) ? { ...info, name: info.kind } : wordAt(text, i, banned)
    if (!found) {
      masked += text[i++]
      continue
    }
    const value = `${found.kind} ${text.slice(i, found.end).toLowerCase()}`
    if (!labels.has(value)) {
      counts[found.kind] = (counts[found.kind] ?? 0) + 1
      labels.set(value, `[${found.name}_${counts[found.kind]}]`)
    }
    masked += labels.get(value)
    i = found.end
  }
  return { counts, masked }
}
