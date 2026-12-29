// 지금 동작하는 콘솔 API(console-api). 연결한 화면만 이 파일을 쓴다.
// api.ts는 아직 합치지 않은 feat/home의 API라서 지금 서버에는 없다. 화면을 연결할 때마다 이쪽으로 옮긴다.
export class ConsoleError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** 관리자 토큰은 화면을 보내 주는 서버가 붙인다 */
async function get<T>(path: string): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api${path}`)
  } catch {
    throw new ConsoleError(0, '서버에 연결할 수 없습니다.')
  }
  const data = await response.json().catch(() => null)
  if (!response.ok || data === null) {
    throw new ConsoleError(response.status, typeof data?.detail === 'string' ? data.detail : '서버에 문제가 생겼습니다. 잠시 후 다시 시도해 주세요.')
  }
  return data as T
}

/** 요청 기록 하나. 콘솔 GET /requests의 응답과 이름이 같다 */
export type RequestLog = {
  /** 응답 헤더 X-Request-ID와 같다 */
  id: string
  team: string
  service: string
  user_id: string | null
  task_name: string | null
  prompt_version: string | null
  model_alias: string
  provider: string | null
  provider_model: string | null
  is_streaming: boolean
  status_code: number
  error_code: string | null
  input_tokens: number | null
  output_tokens: number | null
  /** 달러. 정확한 값을 지키려고 글자로 온다 */
  cost_usd: string | null
  budget_usd: string | null
  /** 이 값을 남기기 전의 기록에는 없다 */
  attempts: number | null
  personal_info: Record<string, number> | null
  first_token_ms: number | null
  latency_ms: number
  created_at: string
}

/** 한 번에 받을 수 있는 가장 많은 수 */
export const REQUEST_LIMIT = 100

export const consoleApi = {
  requests: () => get<RequestLog[]>(`/requests?limit=${REQUEST_LIMIT}`),
  request: (id: string) => get<RequestLog>(`/requests/${id}`),
}
