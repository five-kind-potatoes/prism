// 통계총괄의 예시 값. 아직 서버에 연결하지 않았다. 한 줄은 MVP의 request_logs를 날짜, 팀, 서비스, 모델, 직원으로 묶어 더한 값과 같다.
// 연결할 때는 이 묶음을 주는 집계 API가 필요하다. 캐시로 아낀 금액처럼 request_logs에 없는 값은 넣지 않는다.
import { addDays, today } from './format'

export type UsageRow = {
  day: string
  team: string
  service: string
  model: string
  /** 서비스가 보내지 않으면 비어 있다 */
  user: string | null
  requests: number
  failed: number
  input: number
  output: number
  krw: number
  /** 답한 요청의 응답 시간을 모두 더한 값 */
  latencyMs: number
}

const KRW = 1450
/** 토큰 100만 개당 달러(입력, 출력)와 평균 응답 시간. 요금은 팀의 models 표와 같다 */
export const PRICES: Record<string, [input: number, output: number, ms: number]> = {
  'Claude Haiku 5.5': [0.1, 0.5, 2100],
  'GPT-6 Luna': [0.1, 0.5, 2400],
  'Claude Opus 5.6': [4, 20, 6800],
  'GPT-6.2 Sol': [2, 10, 6100],
}
const FAST = { 'Claude Haiku 5.5': 0.93, 'GPT-6 Luna': 0.07 }
const SMART = { 'Claude Opus 5.6': 0.94, 'GPT-6.2 Sol': 0.06 }
type Service = [team: string, service: string, perDay: number, input: number, output: number, models: Record<string, number>, users: (string | null)[]]
const SERVICES: Service[] = [
  ['개발팀', '연차 챗봇', 3000, 820, 230, FAST, ['emp-014', 'emp-022', 'emp-018']],
  ['개발팀', '코드 리뷰', 3600, 5200, 740, SMART, [null]],
  ['개발팀', '회의록 정리', 900, 6800, 520, FAST, ['emp-009', 'emp-022']],
  ['마케팅팀', '고객 문의 답변', 4200, 1050, 300, FAST, ['emp-027', 'emp-035']],
  ['마케팅팀', '계약서 요약', 1500, 9100, 820, SMART, ['emp-031']],
  ['마케팅팀', '광고 문구 초안', 1400, 630, 400, FAST, [null]],
  ['마케팅팀', '시장 조사', 800, 1500, 600, FAST, ['emp-035']],
]

/** 같은 글자에는 늘 같은 값(0.8~1.2)을 준다. 새로고침해도 숫자가 바뀌지 않는다 */
function wave(text: string): number {
  let hash = 7
  for (const letter of text) hash = (hash * 31 + letter.charCodeAt(0)) % 100_003
  return 0.8 + (hash % 401) / 1000
}

function rowsOf(day: string): UsageRow[] {
  const isWeekend = [0, 6].includes(new Date(day).getUTCDay())
  return SERVICES.flatMap(([team, service, perDay, input, output, models, users]) =>
    Object.entries(models).flatMap(([model, share]) =>
      users.map((user, i) => {
        const part = (users.length - i) / ((users.length * (users.length + 1)) / 2) // 앞에 적은 직원이 더 많이 쓴다
        const requests = Math.round(perDay * (isWeekend ? 0.15 : 1) * share * part * wave(day + service + model + user))
        const [inputPrice, outputPrice, ms] = PRICES[model]
        const failed = Math.round(requests * 0.012 * wave(service + day))
        const krw = ((requests * (input * inputPrice + output * outputPrice)) / 1_000_000) * KRW
        return { day, team, service, model, user, requests, failed, input: requests * input, output: requests * output, krw, latencyMs: (requests - failed) * ms * wave(model + day) }
      }),
    ),
  )
}

/** 최근 24시간의 개인정보 탐지 건수. 비율은 예시이고, MVP에서는 request_logs의 personal_info로 센다 */
export function foundInfo(rows: UsageRow[]): { blocked: number; masked: number } {
  const requests = rows.reduce((sum, r) => sum + r.requests, 0)
  return { blocked: Math.round(requests * 0.0017), masked: Math.round(requests * 0.0214) }
}

/** 60일치 사용량. 이번 달 값은 팀마다 예산 화면의 쓴 금액(spent)과 맞춘다 */
export function usageRows(spent: Record<string, number>): UsageRow[] {
  const month = today().slice(0, 7)
  const rows = Array.from({ length: 60 }, (_, i) => rowsOf(addDays(today(), i - 59))).flat()
  const sizes = Object.fromEntries(
    Object.entries(spent).map(([team, krw]) => {
      const size = krw / rows.reduce((sum, r) => sum + (r.team === team && r.day.startsWith(month) ? r.krw : 0), 0)
      return [team, size > 0.2 && size < 5 ? size : 1] // 월초처럼 차이가 너무 크면 맞추지 않는다
    }),
  )
  return rows.map((r) => {
    const size = sizes[r.team] ?? 1
    const requests = Math.round(r.requests * size)
    return { ...r, requests, failed: Math.min(Math.round(r.failed * size), requests), input: r.input * size, output: r.output * size, krw: r.krw * size, latencyMs: r.latencyMs * size }
  })
}
