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
async function call<T>(method: string, path: string, body?: object): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api${path}`, { method, headers: body && { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
  } catch {
    throw new ConsoleError(0, '서버에 연결할 수 없습니다.')
  }
  const data = await response.json().catch(() => null)
  if (!response.ok || data === null) {
    // 입력 형식이 틀리면(422) detail이 글자가 아니라 목록으로 온다
    const message = response.status === 422 ? '입력한 값을 확인해 주세요.' : '서버에 문제가 생겼습니다. 잠시 후 다시 시도해 주세요.'
    throw new ConsoleError(response.status, typeof data?.detail === 'string' ? data.detail : message)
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
  /** 라우터를 거친 요청이 처음 부른 별칭(prism-auto). 거치지 않았으면 없다 */
  requested_alias: string | null
  /** 라우터가 model_alias를 고른 이유 */
  route_reason: string | null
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

export type Team = {
  id: number
  name: string
  /** 달러. 글자로 온다 */
  monthly_budget_usd: string
  on_limit: 'block' | 'downgrade' | 'notify'
  low_cost_alias: string | null
  requests_per_minute: number
  tokens_per_minute: number
  created_at: string
}

export type TeamLimits = Pick<Team, 'monthly_budget_usd' | 'on_limit' | 'requests_per_minute' | 'tokens_per_minute'> & { low_cost_alias?: string }
/** 이번 달 사용량. 금액은 달러이고 글자로 온다 */
export type TeamUsage = {
  team_id: number
  team: string
  month: string
  monthly_budget_usd: string
  /** 예산에서 뺀 금액. 비용을 모르는 요청은 최대 비용으로 세므로 cost_usd보다 클 수 있다 */
  used_usd: string
  cost_usd: string
  /** 예산이 0이면 비어 있다 */
  used_percent: number | null
  requests: number
}
/** 서비스와 이번 달 사용량. 키를 발급하면 등록된다. 금액은 달러이고 글자로 온다 */
export type Service = {
  id: number
  team_id: number
  team: string
  name: string
  /** 비어 있으면 한도가 없고, 팀 예산만 확인한다 */
  monthly_limit_usd: string | null
  used_usd: string
  cost_usd: string
  /** 한도가 없거나 0이면 비어 있다 */
  used_percent: number | null
  requests: number
  created_at: string
}
export type BudgetAlert = { team: string; month: string; budget_usd: string; used_usd: string; created_at: string }

/** 기간별 합계. 콘솔 GET /stats/usage의 응답과 이름이 같다 */
export type Sum = {
  requests: number
  /** 고장으로 답하지 못한 요청. 규칙대로 막은 요청은 세지 않는다 */
  failed: number
  input_tokens: number
  output_tokens: number
  cost_usd: string
  /** 답변을 마친 요청이 없으면 비어 있다 */
  average_latency_ms: number | null
  blocked: number
  masked: number
}
export type DaySum = Sum & { day: string }
export type NamedSum = Sum & { name: string | null; team: string | null }
export type Stats = { total: Sum; days: DaySum[]; teams: NamedSum[]; services: NamedSum[]; models: NamedSum[]; users: NamedSum[] }

/** 서비스에 발급한 Prism 키. 원문은 발급할 때 한 번만 받는다 */
export type Key = {
  id: number
  /** 키를 쓰는 서비스 이름 */
  name: string
  key_prefix: string
  status: '사용 중' | '교체됨' | '만료됨' | '폐기됨'
  /** 비어 있으면 모든 별칭을 쓸 수 있다 */
  allowed_aliases: string[] | null
  requests_per_minute: number
  tokens_per_minute: number
  /** 비어 있으면 만료되지 않는다 */
  expires_at: string | null
  created_at: string
}
export type TeamKey = Key & { team_id: number; team: string; replaced_at: string | null; revoked_at: string | null }
export type IssuedKey = Key & { key: string }
export type KeyLimits = Pick<Key, 'requests_per_minute' | 'tokens_per_minute'>

/** 모델 하나를 가리키는 값 */
export type Target = { provider: string; model: string }
export type Alias = Target & { alias: string; updated_at: string }
/** 요금은 토큰 100만 개당 달러이고 글자로 온다. 꺼진 모델은 별칭에 연결할 수 없다 */
export type Model = Target & { is_enabled: boolean; input_price: string; cached_price: string; cache_write_price: string; output_price: string }
export type NewModel = Omit<Model, 'is_enabled' | 'provider'> & {
  provider: 'openai' | 'anthropic' | 'fake' | 'fake-claude'
  long_over?: number
  long_input_rate?: string
  long_output_rate?: string
}
export const PROVIDERS: Record<string, string> = { openai: 'OpenAI', anthropic: 'Anthropic', fake: '가짜 LLM (시험용)', 'fake-claude': '가짜 Claude (시험용)' }
/** 연결 모델이 실패했을 때 쓰는 순서. task_name이 비어 있으면 별칭의 기본 순서다 */
export type Fallbacks = { task_name: string; models: Target[] }

/** 한 번에 받을 수 있는 가장 많은 수 */
export const REQUEST_LIMIT = 100

export const consoleApi = {
  requests: () => call<RequestLog[]>('GET', `/requests?limit=${REQUEST_LIMIT}`),
  request: (id: string) => call<RequestLog>('GET', `/requests/${id}`),

  teams: () => call<Team[]>('GET', '/teams'),
  createTeam: (name: string) => call<Team>('POST', '/teams', { name }),
  setTeamLimits: (teamId: number, limits: TeamLimits) => call<Team>('PATCH', `/teams/${teamId}/limits`, limits),
  usage: () => call<TeamUsage[]>('GET', '/usage'),
  services: () => call<Service[]>('GET', '/services'),
  /** null이면 한도를 없앤다 */
  setServiceLimit: (serviceId: number, limit: string | null) => call<Service>('PUT', `/services/${serviceId}/limit`, { monthly_limit_usd: limit }),
  /** start부터 end까지(그날도 포함) */
  stats: (start: string, end: string, teamId?: number) => call<Stats>('GET', `/stats/usage?start=${start}&end=${end}${teamId ? `&team_id=${teamId}` : ''}`),
  budgetAlerts: () => call<BudgetAlert[]>('GET', '/budget-alerts'),

  models: () => call<Model[]>('GET', '/models'),
  createModel: (model: NewModel) => call<Model>('POST', '/models', model),
  switchModel: ({ provider, model }: Target, isEnabled: boolean) => call<Model>('PATCH', `/models/${provider}/${model}`, { is_enabled: isEnabled }),
  /** 게이트웨이가 보고 있는 모델 상태. model은 "공급사/이름"이다 */
  modelStates: () => call<{ model: string; state: string }[]>('GET', '/gateway/models'),
  providerKeys: () => call<{ provider: string; updated_at: string }[]>('GET', '/providers'),
  setProviderKey: (provider: string, key: string) => call<{ provider: string }>('PUT', `/providers/${provider}/key`, { key }),

  aliases: () => call<Alias[]>('GET', '/aliases'),
  setAlias: (alias: string, { provider, model }: Target) => call<Alias>('PUT', `/aliases/${alias}`, { provider, model }),
  fallbacks: (alias: string) => call<Fallbacks[]>('GET', `/aliases/${alias}/fallbacks`),
  /** 별칭의 기본 순서를 바꾼다. 업무별 순서는 그대로 둔다 */
  setFallbacks: (alias: string, models: Target[]) => call<Fallbacks>('PUT', `/aliases/${alias}/fallbacks`, { models: models.map(({ provider, model }) => ({ provider, model })) }),

  keys: () => call<TeamKey[]>('GET', '/keys'),
  issueKey: (teamId: number, body: { name: string; expires_in_days: number; allowed_aliases: string[] | null }) => call<IssuedKey>('POST', `/teams/${teamId}/keys`, body),
  setKeyLimits: (teamId: number, keyId: number, limits: KeyLimits) => call<Key>('PATCH', `/teams/${teamId}/keys/${keyId}/limits`, limits),
  rotateKey: ({ team_id, id }: TeamKey, body: { overlap_hours: number; expires_in_days: number }) => call<IssuedKey>('POST', `/teams/${team_id}/keys/${id}/rotate`, body),
  revokeKey: ({ team_id, id }: TeamKey) => call<Key>('POST', `/teams/${team_id}/keys/${id}/revoke`),
}
