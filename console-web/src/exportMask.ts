// 직원 이름과 사번, 이메일, 전화번호를 가린다. 이름만 적힌 칸뿐 아니라, 내용이나 사유에 섞여 있는 같은 이름도 가린다.
import type { Cell, Report } from './exportFile'

/** 사람이 아니라 계정이나 프로그램의 이름 */
const NOT_PEOPLE = ['관리자', '보안 관리자', '예산 담당자', '관리자 토큰', '소속 없음', '미입력', '직원 ID 미입력']
/** 예: 김지훈 → 김*훈, 이솔 → 이*, emp-014 → ******* */
function maskOne(name: string): string {
  if (!/^[가-힣]{2,}$/.test(name)) return '*'.repeat(Math.min([...name].length, 8))
  return name.length === 2 ? `${name[0]}*` : `${name[0]}${'*'.repeat(name.length - 2)}${name.at(-1)}`
}
/** 여러 명이 든 칸을 나눈다. 예: 김지훈, 이서연 외 3 */
const peopleIn = (text: string) =>
  text
    .replace(/ 외 \d+$/, '')
    .split(', ')
    .map((name) => name.trim())
    .filter((name) => name !== '' && !NOT_PEOPLE.includes(name))

/** 이메일의 @ 앞부분. 주소에 %40으로 적힌 것도 찾는다 */
const EMAIL = /[^\s@,;:<>()[\]{}"'/=?&]{1,64}(?=(?:@|%40)[\w가-힣-]+(?:\.[\w가-힣-]+)*\.[a-z가-힣]{2,})/gi
/** 010-1234-5678, 01012345678, (02) 123-4567, +82 10-1234-5678. 날짜, 금액, 요청 ID는 건드리지 않는다 */
const PHONE = /(?<![\w.+-])(?:\+\d{1,3}(?:[-.\s()]*\d){7,12}|\(?0\d{1,3}\)?[-.\s]{0,2}\d{3,4}[-.\s]?\d{4})(?!\w|-\w)/g
/** 예: kim@prism.co.kr → ****@prism.co.kr, 010-1234-5678 → 010-****-**** */
function maskContacts(text: string): string {
  return text.replace(EMAIL, '****').replace(PHONE, (phone) => {
    let seen = 0
    return phone.replace(/\d/g, (digit) => (++seen > 3 ? '*' : digit))
  })
}

/** facts의 출력자는 누가 뽑았는지 남겨야 해서 가리지 않는다 */
export const WRITER = '출력자'

export function maskReport(report: Report): Report {
  const people = new Set(report.people?.flatMap(peopleIn))
  for (const part of report.parts) {
    if (part.type !== 'table') continue
    part.columns.forEach(({ isPerson }, n) => {
      if (isPerson) for (const row of part.rows) if (typeof row[n] === 'string') peopleIn(row[n]).forEach((name) => people.add(name))
    })
  }
  // 긴 것부터 견준다. 두 글자 이름과 사번은 다른 낱말의 뒷부분과 겹치기 쉬워 앞 글자를 본다. 덜 가리는 것보다 더 가리는 쪽이 낫다
  const names = [...people].sort((a, b) => b.length - a.length).map((name) => {
    const text = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return /^[가-힣]{3,}$/.test(name) ? text : /^[가-힣]{2}$/.test(name) ? `(?<![가-힣])${text}` : `(?<!\\w)${text}(?!\\w)`
  })
  const pattern = names.length > 0 ? new RegExp(names.join('|'), 'g') : null
  const mask = (text: string) => {
    const masked = maskContacts(text)
    return pattern ? masked.replace(pattern, maskOne) : masked
  }
  const maskCell = (cell: Cell) => (typeof cell === 'string' ? mask(cell) : cell)
  return {
    ...report,
    facts: report.facts.map(([name, value]) => [name, name === WRITER ? value : mask(value)]),
    parts: report.parts.map((part) => (part.type === 'table' ? { ...part, rows: part.rows.map((row) => row.map(maskCell)) } : part)),
  }
}
