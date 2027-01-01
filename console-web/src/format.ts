export const won = (amount: number | null) => (amount === null ? '한도 없음' : `${amount.toLocaleString('ko-KR')}원`)

/** 달러. 요청 하나는 1센트보다 훨씬 싸서, 1달러보다 작으면 소수 넷째 자리까지 적는다 */
export function dollars(amount: string | number): string {
  const value = Number(amount)
  if (value > 0 && value < 0.0001) return '$0.0001 미만'
  const digits = Number.isInteger(value) ? 0 : 2
  return `$${value.toLocaleString('en-US', value < 1 ? { maximumFractionDigits: 4 } : { minimumFractionDigits: digits, maximumFractionDigits: digits })}`
}

/** 자리가 좁은 곳의 큰 수. 예: 12.3만 */
export const shortNumber = (value: number) =>
  value.toLocaleString('ko-KR', value < 10_000 ? undefined : { notation: 'compact', maximumFractionDigits: 1, useGrouping: true })

export const monthLabel = (month: string) => `${Number(month.slice(0, 4))}년 ${Number(month.slice(5))}월`

/** 날짜(한국 시각). 올해가 아니면 연도도 붙인다. 예: 12월 27일 */
export function dayLabel(time: string): string {
  const format = (date: Date) => date.toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'long' })
  const [year, ...rest] = format(new Date(time)).split(' ')
  return format(new Date()).startsWith(year) ? rest.join(' ') : [year, ...rest].join(' ')
}

/** 그때의 날짜(한국 시각). 예: 2026-12-27 */
export const dayOf = (time: string | Date) => new Date(time).toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' })

/** 오늘(한국 시각). 예: 2026-12-27 */
export const today = () => dayOf(new Date())

export const addDays = (day: string, count: number) => new Date(Date.parse(day) + count * 86_400_000).toISOString().slice(0, 10)

/** 그날부터 오늘까지 지난 날(한국 시각). 오늘이면 0 */
export const daysSince = (time: string) =>
  Math.round((Date.parse(today()) - Date.parse(dayOf(time))) / 86_400_000)

/** 날짜와 시각(한국 시각). 예: 어제 18:40 */
export function timeLabel(time: string): string {
  const clock = new Date(time).toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return `${nearDay(time)} ${clock}`
}

/** 초까지 적은 날짜와 시각(한국 시각). 예: 2026-12-28 21:19:05 */
export const exactTime = (time: string) => new Date(time).toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' })

/** 오늘, 어제, 또는 날짜 */
export const nearDay = (time: string) => ['오늘', '어제'][daysSince(time)] ?? dayLabel(time)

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

/** 칸 너비가 늘 같도록 오래된 날짜는 짧게 적는다. 예: 오늘 14:37, 2026.12.30 22:38 */
export const shortTime = (at: string) => (daysSince(at) < 2 ? timeLabel(at) : exactTime(at).slice(0, 16).replaceAll('-', '.'))
