export const won = (amount: number | null) => (amount === null ? '한도 없음' : `${amount.toLocaleString('ko-KR')}원`)

export const monthLabel = (month: string) => `${Number(month.slice(0, 4))}년 ${Number(month.slice(5))}월`

/** 날짜(한국 시각). 올해가 아니면 연도도 붙인다. 예: 12월 27일 */
export function dayLabel(time: string): string {
  const format = (date: Date) => date.toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'long' })
  const [year, ...rest] = format(new Date(time)).split(' ')
  return format(new Date()).startsWith(year) ? rest.join(' ') : [year, ...rest].join(' ')
}

/** 오늘(한국 시각). 예: 2026-12-27 */
export const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' })

export const addDays = (day: string, count: number) => new Date(Date.parse(day) + count * 86_400_000).toISOString().slice(0, 10)

/** 이번 달(한국 시각)의 마지막 날. 예: 2026-12-31 */
export function monthEnd(): string {
  const [year, month] = nextMonths()[0].split('-').map(Number)
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)
}

/** 이번 달(한국 시각)부터 12개월. 예: 2026-12 */
export function nextMonths(): string[] {
  const [year, month] = today().split('-').map(Number)
  return Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(year, month - 1 + i, 1)).toISOString().slice(0, 7))
}
