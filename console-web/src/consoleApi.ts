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

/** 화면을 보던 중에 로그인이 끝났다고 알리는 이벤트 */
export const LOGIN_ENDED = 'prism-login-ended'

/** 누구인지는 브라우저가 함께 보내는 로그인 쿠키로 서버가 안다 */
async function call<T>(method: string, path: string, body?: object): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api${path}`, { method, headers: body && { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
  } catch {
    throw new ConsoleError(0, '서버에 연결할 수 없습니다.')
  }
  if (response.status === 204) return undefined as T
  if (response.status === 401 && !path.startsWith('/auth/')) dispatchEvent(new Event(LOGIN_ENDED))
  const data = await response.json().catch(() => undefined) // 보여 줄 것이 없으면 null을 보내는 주소가 있다
  if (!response.ok || data === undefined) {
    // 입력 형식이 틀리면(422) detail이 글자가 아니라 목록으로 온다
    const message = response.status === 422 ? '입력한 값을 확인해 주세요.' : '서버에 문제가 생겼습니다. 잠시 후 다시 시도해 주세요.'
    throw new ConsoleError(response.status, typeof data?.detail === 'string' ? data.detail : message)
  }
  return data as T
}

/** 콘솔 역할. 이름과 설명은 roles.ts에 있다 */
export type Role = 'admin' | 'org_manager' | 'budget_manager' | 'developer' | 'security_admin' | 'auditor' | 'employee'
/** 이번 달에 내 한도에서 쓴 금액. 한도가 없으면 limit_usd가 비어 있다 */
export type MyUsage = { used_usd: string; limit_usd: string | null; used_percent: number | null; services: { name: string; used_usd: string; requests: number }[] }
/** 연결 프로그램으로 로그인한 내 PC */
export type ConnectedPC = { id: number; device_name: string; created_at: string; last_used_at: string; expires_at: string }
/** 콘솔 권한. 서버의 app/auth.py와 같다 */
export type Permission = 'budget.view' | 'budget.edit' | 'budget.total' | 'budget.sync' | 'team.edit' | 'model.view' | 'model.edit' | 'provider_key.edit' | 'key.view' | 'key.edit' | 'record.view' | 'stats.view' | 'security.edit' | 'security_record.view' | 'guardrail.edit' | 'policy.view' | 'policy.edit' | 'action.view'
/** is_allowed는 소속 팀이 개발 도구를 로그인으로 쓸 수 있는지 */
export type Connector = { name: string; employee_no: string; team: string | null; is_allowed: boolean }
/** permissions는 권한마다 쓸 수 있는 조직 번호다. null이면 회사 전체 */
/** expires_in은 로그인이 끝날 때까지 남은 초 */
export type Me = { employee_no: string; name: string; role: Role; team: string | null; position: string | null; expires_in: number; permissions: Partial<Record<Permission, number[] | null>> }
export type Position = { id: number; name: string }
export type Place = { team_id: number | null; position_id: number | null }
/** scope_ids는 역할을 맡은 조직. 그 아래 조직도 모두 맡지만 여기에는 없다 */
export type Account = Place & { id: number; employee_no: string; login_id: string | null; email: string | null; is_company_linked: boolean; name: string; role: Role; team: string | null; position: string | null; is_active: boolean; /** 사용 중지의 마지막 날. 비어 있으면 풀 때까지 */ suspended_through: string | null; scope_ids: number[]; /** 직원 명단에서 빠져 퇴사 처리한 시각 */ left_at: string | null; /** 직원 명단 파일로 받은 시각. 있으면 이메일, 팀, 직위를 바꿀 수 없다 */ hr_synced_at: string | null; created_at: string }
/** 직원 명단의 한 줄. 이메일, 팀, 직위는 비워 두면 지금 값을 그대로 둔다 */
export type NewAccount = Place & { employee_no: string; name: string; email: string | null }
export type RosterRow = { employee_no: string; name: string; email: string; team_code: string; team: string; position: string }
/** 파일을 올리면 한 줄이 어떻게 되는지 */
export type ImportResult = { name: string; status: 'new' | 'changed' | 'same' | 'error' | 'missing'; message: string; /** missing(전에 받았는데 파일에서 빠짐)이거나 이름이 바뀔 때만 있는 번호 */ id?: number | null; /** 올린 뒤에 관리자가 따로 확인할 일이 있는지 */ needs_check?: boolean }
export type RosterResult = ImportResult & { employee_no: string; /** 이름이 바뀔 때만 있는, 등록된 이름 */ old_name?: string | null; /** 파일에 없는 직원을 퇴사 처리하면 폐기되는 Prism 키의 수 */ keys: number }
/** 조직별 예산 파일의 한 줄. 금액은 적힌 글 그대로 보내고 서버가 읽는다 */
export type BudgetRow = { code: string; name: string; budget: string }
/** parent는 위 조직의 코드다. 비어 있으면 맨 위 조직이다 */
export type OrgRow = { code: string; name: string; parent: string }
export type OrgResult = ImportResult & { code: string }
/** 회사 로그인에서 직원을 찾는 값 */
export type MatchBy = 'email' | 'employee_no'
export type LoginSettings = {
  /** 직원의 비밀번호 로그인. 전체 관리자는 언제나 된다 */
  is_password_on: boolean
  /** 비밀번호가 있는 직원 수. 직원 비밀번호를 끄면 이만큼 지워진다 */
  password_count: number
  is_company_on: boolean
  issuer: string | null
  client_id: string | null
  /** 비밀 값의 원문은 서버가 다시 보내지 않는다 */
  has_secret: boolean
  match_by: MatchBy
  employee_no_claim: string
  tested_at: string | null
  /** 시험할 때 회사가 보낸 값과, 그 값으로 찾은 직원 */
  test_value: string | null
  test_name: string | null
  callback_urls: string[]
  links: { console: string; chat: string }
  socials: Record<Social, SocialSettings>
}
/** 회사 로그인이 없는 회사가 쓰는 로그인 */
export type Social = 'google' | 'microsoft'
/** company는 우리 회사 계정인지 확인하는 값. 구글은 회사 도메인, 마이크로소프트는 테넌트 ID */
export type SocialSettings = { is_on: boolean; client_id: string | null; has_secret: boolean; company: string | null; is_personal_allowed: boolean; tested_at: string | null; test_value: string | null; test_name: string | null }
export type SocialConnection = { client_id: string; client_secret?: string; company: string; is_personal_allowed: boolean }
export type LoginMethods = { password: boolean; company: boolean } & Record<Social, boolean>
export type Connection = { issuer: string; client_id: string; client_secret?: string; match_by: MatchBy; employee_no_claim: string }
/** 서버가 한 번에 주는 기록의 최대 건수 */
const RECORD_LIMIT = 1000
/** 남아 있는 기록을 모두 읽는다. 많으면 서버가 나눠 주므로 끝까지 이어 받는다 */
async function readAll<T extends { id: number }>(path: string): Promise<T[]> {
  const all: T[] = []
  for (;;) {
    const last = all.at(-1)
    const more = await call<T[]>('GET', `${path}?limit=${RECORD_LIMIT}${last ? `&before=${last.id}` : ''}`)
    all.push(...more)
    if (more.length < RECORD_LIMIT) return all
  }
}
export type AdminAction = {
  id: number
  /** 비어 있으면 사람이 아니라 관리자 토큰을 쓴 프로그램이다 */
  employee_no: string | null
  name: string
  /** 작업한 사람이 지금 속한 부서 */
  team: string | null
  action: string
  method: string
  path: string
  details: unknown
  status_code: number | null
  created_at: string
  /** 어떤 기록인지. 예: 조직, 예산, 보안 */
  category: string
  /** 화면에 보일 짧은 작업 이름. 저장된 이름은 action이다 */
  label: string
  /** 대상의 종류. 예: 직원, 팀 */
  target_kind: string
  /** 무엇에 한 일인지. 기록에서 알 수 없으면 null */
  target: string | null
  /** 보낸 내용을 [이름, 값]으로 읽기 쉽게 바꾼 것 */
  facts: [string, string][]
  /** 목록에 보일 한 줄. facts보다 짧다 */
  summary: string
  /** 실패한 까닭 */
  failure: string | null
}

/** 개인정보를 찾은 요청을 어떻게 했는지. 막음 또는 가림 */
export type Privacy = 'blocked' | 'masked'
/** 질문 하나를 라우터에 물어본 결과 */
/** 점수를 움직인 특징과 크기. 양수는 저비용 쪽, 음수는 고성능 쪽 */
export type RouteFactors = Record<string, number>
export type RouteChoice = { alias: string; reason: string; score: number | null; threshold: number | null; factors: RouteFactors | null }
export type RouteKind = 'clear' | 'unsure' | 'rule' | 'failed' | 'other'
/** prism-auto 요청 하나의 판단. 점수는 이 기록이 생기기 전의 요청이면 null */
export type RouteLog = {
  /** 요청 ID */
  id: string
  at: string
  service: string
  /** 직원이 지금 속한 부서. 직원을 모르면 돈을 낸 팀 */
  place: string
  person: string | null
  task_name: string | null
  /** 실제로 보낸 별칭 */
  alias: string
  model: string | null
  reason: string | null
  kind: RouteKind
  status_code: number
  /** 라우터가 고른 별칭 */
  picked_alias: string | null
  score: number | null
  threshold: number | null
  factors: RouteFactors | null
  router_version: string | null
  took_ms: number | null
}
export type RouteSearch = { query: string; /** 부서 이름들. 비면 전체 */ place: string[]; alias: string; kind: string; start: string; end: string; sort: 'at' | 'service' | 'place' | 'person' | 'alias' | 'kind' | 'score' | 'took'; is_down: boolean; limit: number; offset: number }
export type RoutePage = { total: number; counts: { requests: number; fast: number; scored: number; unsure: number; rule: number; failed: number; took_ms: number | null }; logs: RouteLog[] }

export type RouterSettings = { is_on: boolean; level: number }
/** 최근 30일의 prism-auto 요청. 금액은 달러 */
export type RouterSavings = { requests: number; fast_requests: number; cost_usd: string; saved_usd: string }

export type McpAuthType = 'none' | 'bearer' | 'header'
export type McpCredentialScope = 'shared' | 'per_user_oauth' | 'per_user_token'
export type McpPreset = {
  id: string
  category: 'dev' | 'collab' | 'infra' | 'biz' | 'internal'
  category_label: string
  auth_mode: 'no_auth' | 'api_token' | 'oauth_or_token'
  name: string
  display_name: string
  description: string
  url: string
  auth_type: McpAuthType
  auth_header_name: string
  extra_headers: Record<string, string>
  recommended_denied_tools: string[]
  token_hint: string
}
export type McpToolSummary = { name: string; description?: string }
export type McpServer = {
  id: number
  name: string
  display_name: string
  description: string
  url: string
  auth_type: McpAuthType
  auth_header_name: string
  has_token: boolean
  credential_scope: McpCredentialScope
  oauth_client_id: string | null
  has_oauth_secret: boolean
  oauth_scopes: string
  extra_headers: Record<string, string>
  enabled: boolean
  timeout_ms: number
  cached_tools: McpToolSummary[]
  last_synced_at: string | null
  last_sync_error: string | null
  created_at: string
  updated_at: string
}
export type McpPermission = {
  id: number
  server_id: number
  server_name: string
  server_display_name: string
  team_id: number | null
  team_name: string | null
  api_key_id: number | null
  api_key_name: string | null
  allowed_tools: string[]
  denied_tools: string[]
  enabled: boolean
  created_at: string
  updated_at: string
}
export type McpCallLog = {
  id: string
  run_id: string | null
  team: string
  /** 직원이 지금 속한 부서. 직원을 모르면 돈을 낸 팀 */
  place: string
  service: string
  user_id: string | null
  employee: string | null
  server_id: number | null
  server_name: string
  tool_name: string
  status: string
  error_code: string | null
  personal_info: Record<string, number> | null
  logged_info: Record<string, number> | null
  latency_ms: number
  created_at: string
}
export type AgentRunSummary = {
  run_id: string
  team: string
  /** 직원이 지금 속한 부서. 직원을 모르면 돈을 낸 팀 */
  place: string
  user_id: string | null
  employee: string | null
  llm_calls: number
  mcp_calls: number
  blocked_calls: number
  masked_calls: number
  total_cost_usd: string
  started_at: string
  finished_at: string
}
export type AgentRunEvent = {
  kind: 'llm' | 'mcp'
  id: string
  created_at: string
  latency_ms: number
  status: string
  error_code: string | null
  personal_info: Record<string, number> | null
  model_alias: string | null
  provider_model: string | null
  input_tokens: number | null
  output_tokens: number | null
  cost_usd: string | null
  server_name: string | null
  tool_name: string | null
}
export type AgentRunDetail = { summary: AgentRunSummary; events: AgentRunEvent[] }

/** 요청 기록 하나. 콘솔 GET /requests의 응답과 이름이 같다 */
export type RequestLog = {
  /** 응답 헤더 X-Request-ID와 같다 */
  id: string
  team: string
  service: string
  user_id: string | null
  /** 직원 명단에 있는 이름. 명단에 없으면 null */
  employee: string | null
  /** 직원이 지금 속한 부서. 직원을 모르면 돈을 낸 팀 */
  place: string
  task_name: string | null
  prompt_version: string | null
  model_alias: string
  /** 라우터를 거친 요청이 처음 부른 별칭(prism-auto). 거치지 않았으면 없다 */
  requested_alias: string | null
  /** 이 질문을 통과시킨 보안 예외 신청의 번호 */
  exception_ids: number[] | null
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
  /** 그대로 보내고 기록만 한 값. 가드레일에서 "기록만"으로 정한 항목이다 */
  logged_info: Record<string, number> | null
  /** 질문이 회사 기밀인 정도(0~1). 검사하지 않았으면 비어 있다 */
  confidential_score: number | null
  first_token_ms: number | null
  latency_ms: number
  /** 저장한 답변을 다시 썼는지. AI를 불렀으면 비어 있다 */
  answer_reuse: 'same' | 'similar' | null
  saved_usd: string | null
  /** 대화가 길어 AI에 보내지 않은 앞부분의 질문 수 */
  trimmed_turns: number | null
  created_at: string
}

export type Team = {
  id: number
  name: string
  /** 직원이 Claude Code와 Codex를 로그인으로 쓸 수 있는지 */
  allows_tool_login: boolean
  /** 위 조직. 비어 있으면 맨 위 조직이다 */
  parent_id: number | null
  /** 이 팀이 직접 내는 비용의 예산. 달러이고 글자로 온다 */
  monthly_budget_usd: string
  /** 아래 조직까지 합친 예산. 비어 있으면 확인하지 않는다 */
  org_budget_usd: string | null
  /** 한도를 따로 정하지 않은 팀원의 한 달 한도. 비어 있으면 한도가 없다 */
  default_user_limit_usd: string | null
  on_limit: 'block' | 'downgrade' | 'notify'
  low_cost_alias: string | null
  requests_per_minute: number
  tokens_per_minute: number
  /** 재무 시스템에서 정한 예산을 파일로 받은 시각 */
  budget_synced_at: string | null
  /** 전사 정책에서 금액과 위 조직을 고정했는지 */
  is_budget_locked: boolean
  /** 금액은 고정했지만 정한 범위 안에서 옮길 수는 있는지 */
  is_budget_movable: boolean
  is_parent_locked: boolean
  /** 조직도 파일로 받은 시각. 있으면 이름을 바꾸거나 지울 수 없다 */
  hr_synced_at: string | null
  /** 인사 시스템의 조직 코드. 콘솔에서 등록한 조직이면 null */
  code: string | null
  /** 조직도 파일에서 빠져 없어진 조직으로 처리한 시각 */
  closed_at: string | null
  created_at: string
}

export type TeamLimits = Pick<Team, 'on_limit' | 'requests_per_minute' | 'tokens_per_minute'> & { monthly_budget_usd?: string; low_cost_alias?: string; /** 연동으로 받은 예산을 고칠 때 꼭 적는다 */ reason?: string }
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
  /** 아래 조직의 수. org_로 시작하는 값은 아래 조직까지 합친 것이다 */
  below: number
  org_budget_usd: string | null
  org_used_usd: string
  /** 조직 전체 예산이 없거나 0이면 비어 있다 */
  org_used_percent: number | null
  /** 자신부터 맨 위 조직까지, 조직 전체 예산이 가장 적게 남은 곳. 정한 곳이 없으면 비어 있다. 이미 넘었으면 0보다 작다 */
  org_left_usd: string | null
  org_left_by_id: number | null
  org_left_by: string | null
}
/** 서비스와 이번 달 사용량. 키를 발급하면 등록된다. 금액은 달러이고 글자로 온다 */
export type Service = {
  id: number
  team_id: number
  team: string
  name: string
  /** 비어 있으면 한도가 없고, 팀 예산만 확인한다 */
  monthly_limit_usd: string | null
  /** 비용을 낼 팀. owner_team은 운영하는 팀, user_team은 질문한 직원의 팀 */
  billed_to: 'owner_team' | 'user_team'
  used_usd: string
  cost_usd: string
  /** 한도가 없거나 0이면 비어 있다 */
  used_percent: number | null
  requests: number
  /** same은 같은 질문, similar는 말투만 다른 질문까지 저장한 답변을 다시 쓴다 */
  answer_reuse: 'off' | 'same' | 'similar'
  /** 답변을 저장해 두는 시간(분) */
  answer_reuse_minutes: number
  /** 긴 대화에서 남길 최근 질문 수. 비어 있으면 줄이지 않는다 */
  keep_turns: number | null
  /** 이번 달에 저장한 답변을 다시 쓴 요청과 아낀 금액 */
  reused: number
  saved_usd: string
  created_at: string
}
export type Saving = Pick<Service, 'answer_reuse' | 'answer_reuse_minutes' | 'keep_turns'>
/** 직원용 키를 받을 수 있는 직원 */
export type KeyOwner = { id: number; employee_no: string; name: string; team_id: number }
/** 직원의 한도와 이번 달 사용량. 질문한 직원의 팀이 비용을 내는 서비스와 직원용 키만 센다 */
export type EmployeeUsage = {
  id: number
  employee_no: string
  name: string
  team_id: number
  team: string
  /** 이 직원에게 따로 정한 한도 */
  monthly_limit_usd: string | null
  /** 실제로 적용되는 한도. 비어 있으면 한도가 없다 */
  limit_usd: string | null
  used_usd: string
  /** 한도가 없거나 0이면 비어 있다 */
  used_percent: number | null
  requests: number
}
/** is_org면 아래 조직까지 합친 예산의 알림이다 */
/** 평소보다 갑자기 많이 쓴 날. usual_usd는 평소 하루에 쓰는 금액이고, 쓴 날이 적으면 비어 있다 */
export type UsageAlert = { team: string; day: string; used_usd: string; usual_usd: string | null; top_service: string | null; top_usd: string | null; created_at: string }
export type BudgetAlert = { team: string; is_org: boolean; month: string; budget_usd: string; used_usd: string; created_at: string }

/** 직원이 자기 한도를 올려 달라고 낸 신청 */
export type BudgetRequest = MyBudgetRequest & {
  account_id: number
  employee_no: string
  name: string
  /** 기다리는 신청은 직원의 지금 팀 */
  team_id: number
  team: string
}
/** 본인이 낸 신청 */
export type MyBudgetRequest = {
  id: number
  /** 지금 한도에 더할 금액. 한도가 없던 직원이면 새 한도 */
  amount_usd: string
  /** 제목 없이 낸 신청이면 null */
  title: string | null
  reason: string
  status: 'pending' | 'approved' | 'rejected' | 'canceled'
  /** 기다리는 것은 결재 중(pending)과 결재가 끝나 예산 담당자를 기다리는 것(review)으로 나뉜다 */
  state: 'pending' | 'review' | 'approved' | 'rejected' | 'canceled'
  /** 결재경로 없이 낸 옛 신청이면 비어 있다 */
  steps: ApprovalStep[]
  /** 1인 결재. 신청한 직원이 혼자 결재까지 했다 */
  is_solo: boolean
  approved_usd: string | null
  /** 승인해서 바뀐 한도 */
  limit_usd: string | null
  /** 반려한 이유 */
  comment: string | null
  /** 승인하거나 반려한 예산 담당자. 결재자가 반려했으면 null */
  decided_by: string | null
  created_at: string
  closed_at: string | null
}
/** 내가 결재할 신청에서 내가 맡은 단계. is_final이면 승인할 때 마지막 담당자에게 넘어간다 */
export type MyPart = { is_my_turn: boolean; is_final: boolean; my_kind: PathKind; my_at: string | null }
/** 내가 결재할 예산 신청. 신청한 직원의 지금 한도와 사용액은 내 차례일 때만 있다. 그사이 계정이 중지됐으면 used_usd가 null이다 */
export type ReceivedBudget = BudgetRequest & MyPart & { now_limit_usd: string | null; used_usd: string | null }
/** 보안 예외를 신청할 때 한꺼번에 고르는 가드레일. refused는 신청할 수 없어 들어가지 않는 대상의 이름 */
export type ExceptionRail = { id: number; name: string; item_ids: number[]; refused: string[] }
export type PathKind = '검토' | '협조' | '결재' | '전결' | '대결' | '전대결' | '공석'
export type Absence = '연가' | '출장' | '교육'
/** 신청할 때 보내는 결재경로 */
export type PathBody = { account_id: number; kind: PathKind; absence: Absence | null }[]
/** 저장해 둔 결재경로(보고경로그룹). missing은 계정이 중지돼 빠진 사람의 이름 */
export type ApprovalGroup = { id: number; name: string; created_at: string; steps: (Approver & { kind: PathKind; absence: Absence | null })[]; missing: string[] }
export type ApproverTeam = { id: number; name: string; parent_id: number | null }
export type Approver = { id: number; name: string; team: string | null; position: string | null }
/** 결재 한 단계. waiting은 앞사람을 기다리는 것, absent는 자리에 없어 건너뛰는 사람 */
export type ApprovalStep = Omit<Approver, 'id'> & { kind: PathKind; absence: Absence | null; status: 'waiting' | 'pending' | 'approved' | 'rejected' | 'absent'; at: string | null }
/** 보안 예외로 통과한 질문을 보낼 곳. 사내 AI 또는 외부 AI */
export type SendsTo = 'internal' | 'external'
/** 다른 사람이 보는 보안 예외 신청 */
export type SecurityException = MySecurityException & {
  employee_no: string
  name: string
  team: string | null
  /** 거짓이면 그사이 대상이 지워졌거나 위험한 대상이 되어 승인할 수 없다 */
  is_requestable: boolean
  /** 승인하기 전에 종료일이 지났다 */
  is_expired: boolean
  /** 회사에 사내 AI가 등록되어 있다. 없으면 사내 AI로 보내게 승인할 수 없다 */
  has_internal_ai: boolean
}
export type ReceivedException = SecurityException & MyPart
/** 직원이 검사 대상을 며칠만 풀어 달라고 낸 신청 */
export type MySecurityException = {
  id: number
  /** 신청했을 때의 검사 대상. 그사이 지웠으면 번호가 없다 */
  items: { id: number | null; name: string }[]
  /** 신청한 기간 */
  start_on: string
  end_on: string
  /** 제목 없이 낸 신청이면 null */
  title: string | null
  reason: string
  status: 'pending' | 'approved' | 'rejected' | 'canceled'
  /** 기다리는 것은 결재 중(pending)과 결재가 끝나 보안 관리자를 기다리는 것(review), 승인한 것은 시작 전(scheduled), 적용 중(active), 끝난 것(ended)으로 나뉜다 */
  state: 'pending' | 'review' | 'scheduled' | 'active' | 'ended' | 'rejected' | 'canceled'
  /** 허용하는 첫날과 마지막 날 */
  since: string | null
  through: string | null
  /** 보안 관리자가 승인하면서 고른 곳. 승인 전에는 null */
  sends_to: SendsTo | null
  steps: ApprovalStep[]
  /** 1인 결재. 신청한 직원이 혼자 결재까지 했다 */
  is_solo: boolean
  /** 승인하거나 반려한 보안 관리자. 결재자가 반려했으면 null */
  decided_by: string | null
  /** 반려한 이유 */
  comment: string | null
  created_at: string
  closed_at: string | null
  stopped_at: string | null
  stopped_by: string | null
}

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
/** team은 돈을 낸 팀이다. employee와 employee_team은 직원별 합계에만 있고, 명단에 없는 직원이면 null이다 */
export type NamedSum = Sum & { name: string | null; team: string | null; employee: string | null; employee_team: string | null }
export type Stats = { total: Sum; days: DaySum[]; teams: NamedSum[]; services: NamedSum[]; models: NamedSum[]; users: NamedSum[] }

/** 가드레일에 걸린 질문의 수. requests는 걸리지 않은 것까지 더한 전체다 */
export type GuardSum = { requests: number; blocked: number; masked: number }
/** 보안총괄에서 개인정보가 맞는지 판단한 일. wrong은 "개인정보 아님"으로 판단한 것이다 */
export type Judged = { judged: number; wrong: number }
/** 콘솔 GET /stats/security의 응답과 이름이 같다. previous는 바로 앞의 같은 날짜 수다 */
export type SecurityStats = {
  current: GuardSum & Judged
  previous: GuardSum & Judged
  days: (GuardSum & { day: string })[]
  kinds: (Judged & { name: string; blocked: number; masked: number; logged: number; previous: number; /** 지금 검사하는지 */ is_checked: boolean })[]
  teams: (GuardSum & { name: string; top_kind: string | null })[]
}

/** 직원의 질문인지 AI가 부른 MCP 도구인지. 비어 있으면 둘 다다 */
export type GuardSource = '' | 'question' | 'mcp'
/** 걸린 질문과 MCP 호출을 고르는 조건. found는 막거나 가린 것이다. 비워 두면 전체다. team은 부서 이름들을 줄바꿈으로 이은 것이고 첫 줄이 고른 부서다 */
export type HitFilter = { start: string; end: string; result: 'found' | 'blocked' | 'masked' | 'logged'; kind: string; team: string; source: GuardSource }
/** 걸린 질문이나 MCP 호출 하나. 원문은 저장하지 않으므로 없다 */
export type GuardHit = {
  id: string
  source: 'question' | 'mcp'
  at: string
  user_id: string | null
  employee: string | null
  team: string
  service: string
  /** MCP에서 부른 도구 */
  tool: string | null
  is_blocked: boolean
  personal_info: Record<string, number> | null
  logged_info: Record<string, number> | null
}

/** 서비스에 발급한 Prism 키. 원문은 발급할 때 한 번만 받는다 */
export type Key = {
  id: number
  /** 키를 쓰는 서비스 이름. 직원용 키면 키를 알아볼 이름 */
  name: string
  /** 직원용 키의 주인. 서비스의 키면 비어 있다 */
  employee: string | null
  key_prefix: string
  status: '사용 중' | '교체됨' | '꺼짐' | '만료됨' | '폐기됨'
  /** 비어 있으면 모든 별칭을 쓸 수 있다 */
  allowed_aliases: string[] | null
  requests_per_minute: number
  tokens_per_minute: number
  /** 비어 있으면 만료되지 않는다 */
  expires_at: string | null
  created_at: string
}
export type TeamKey = Key & { team_id: number; team: string; replaced_at: string | null; revoked_at: string | null; disabled_at: string | null }
export type IssuedKey = Key & { key: string }
export type KeyLimits = Pick<Key, 'requests_per_minute' | 'tokens_per_minute'>

/** 모델 하나를 가리키는 값 */
export type Target = { provider: string; model: string }
export type Alias = Target & { alias: string; updated_at: string }
/** 요금은 토큰 100만 개당 달러이고 글자로 온다. 꺼진 모델은 별칭에 연결할 수 없다 */
export type Model = Target & { is_enabled: boolean; input_price: string; cached_price: string; cache_write_price: string; output_price: string }
export type NewModel = Omit<Model, 'is_enabled' | 'provider'> & {
  provider: 'openai' | 'anthropic' | 'gemini' | 'local' | 'fake' | 'fake-claude' | 'fake-gemini'
  long_over?: number
  long_input_rate?: string
  long_output_rate?: string
}
export const PROVIDERS: Record<string, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  local: '사내 LLM',
  fake: '가짜 LLM (시험용)',
  'fake-claude': '가짜 Claude (시험용)',
  'fake-gemini': '가짜 Gemini (시험용)',
}
/** 공급사 키를 등록해야 쓸 수 있는 공급사인지. 사내 LLM과 가짜 LLM은 키가 없다 */
export const needsKey = (provider: string) => provider === 'openai' || provider === 'anthropic' || provider === 'gemini'
/** 연결 모델이 실패했을 때 쓰는 순서. task_name이 비어 있으면 별칭의 기본 순서다 */
export type Fallbacks = { task_name: string; models: Target[] }

/** 기본 제공 검사 항목. 서버의 app/guardrails.py와 같다 */
export type BuiltIn = 'rrn' | 'card' | 'key' | 'phone' | 'email' | 'account' | 'passport' | 'license' | 'password' | 'name' | 'address' | 'confidential'
/** 검사 항목을 묶어 보이는 이름 */
export type Category = '고유식별정보' | '금융정보' | '연락처' | '인증정보' | '회사 정보'
/** 검사 항목. 여러 가드레일에 담을 수 있다 */
export type GuardrailItem = {
  name: string
  category: Category
  built_in: BuiltIn | null
  method: 'shape' | 'word' | 'regex' | 'ai'
  /** 번호 예시나 단어. 정규식과 AI 판단 기준은 하나만 담는다 */
  find_values: string[]
  /** 기본 제공 항목에 더한 번호 예시 */
  extra_examples: string[]
  skip_values: string[]
  /** AI 판단에만 쓴다. 비어 있으면 기본 프롬프트 */
  system_prompt: string
}
/** version은 저장할 때마다 늘어난다. 읽은 뒤에 다른 사람이 저장했으면 서버가 거절한다 */
export type SavedItem = GuardrailItem & { id: number; version: number; week: number; is_off: boolean }
type GuardAction = { action: 'block' | 'mask' | 'log' }
/** 가드레일에는 담은 항목의 번호와 처리만 있다 */
export type GuardrailMember = GuardAction & { id: number }
export type SavedGuardrail = { id: number; name: string; version: number; items: GuardrailMember[] }
/** 문장 시험의 결과. parts를 이으면 시험한 문장이고, item은 걸린 항목의 순서다 */
/** 모델에 물어본 결과. 검사에서 막으면 모델을 부르지 않아 answer가 없다 */
export type ModelAnswer = { guard: TrialResult; model: string | null; answer: string | null; is_cut: boolean }
export type TrialResult = { result: 'block' | 'mask' | 'pass'; parts: { text: string; item: number | null }[]; sent: string; message: string; confidential: number | null }
/** guardrail_id가 비어 있으면 가드레일이 아니라 검사 대상을 바꾼 기록이다 */
export type GuardrailRecord = { id: number; guardrail_id: number | null; guardrail: string; summary: string; reason: string | null; employee_no: string | null; name: string; team: string | null; created_at: string }

/** follow는 적용 순서에서 다음 정책의 값을 따른다는 뜻이다 */
export type PolicyMode = 'follow' | 'all' | 'chosen'
/** 정책 하나. team_id가 비어 있으면 전 직원에게 적용한다. 예산은 팀에 저장돼 있어 여기에 없다 */
/** LLM 정책은 alias_mode를, MCP 정책은 tool_mode와 result_mode를 정한다. guard_mode는 질문이나 도구에 보낼 값의 검사다 */
export type PolicyKind = 'llm' | 'mcp'
export type SavedPolicy = { id: number; kind: PolicyKind; name: string; team_id: number | null; team: string | null; is_base: boolean; is_on: boolean; /** 팀 정책보다 먼저 적용하는 전 직원 정책 */ is_first: boolean; guard_mode: PolicyMode; guardrails: { id: number; name: string }[]; alias_mode: PolicyMode; aliases: string[]; tool_mode: PolicyMode; /** 서버 번호마다 고른 도구. 없는 서버는 쓸 수 없다 */ tools: Record<number, string[]>; result_mode: PolicyMode; result_guardrails: { id: number; name: string }[]; version: number; updated_at: string }
export type PolicyBody = Pick<SavedPolicy, 'kind' | 'name' | 'team_id' | 'is_first' | 'guard_mode' | 'alias_mode' | 'aliases' | 'tool_mode' | 'tools' | 'result_mode'> & { guardrail_ids: number[]; result_guardrail_ids: number[] }
/** 팀 하나에 적용되는 정책. policy_ids는 먼저 확인하는 순서다 */
/** 정책 화면에서 바꾼 예산. 예산 화면과 같은 값이고 바꾼 것만 보낸다 */
export type PolicyBudget = { monthly_budget_usd?: string; org_budget_usd?: string; on_limit?: Team['on_limit']; low_cost_alias?: string }
export type AppliedPolicy = { team_id: number; team: string; policy_ids: number[]; guard_policy_id: number; alias_policy_id: number | null; tool_policy_id: number | null; result_policy_id: number | null }
/** always=모든 팀이 검사, team=정책에서 고른 팀만, out=회사 기준에서 뺌 */
export type ItemMode = 'always' | 'team' | 'out'
/** 관리자 수정을 허용했을 때의 범위. 1부터는 위로 몇 단계 올라간 조직 안인지, 99는 모든 부서, 100은 예산의 금액과 합계까지 */
export type MoveScope = number
export type ScopeChoice = { scope: MoveScope; groups: { name: string; total: string; members: string[] }[]; /** 위 조직이 같은 두 조직. 이 단계면 두 조직과 그 아래끼리 모두 옮길 수 있음 */ example: { one: string; other: string; has_below: boolean } | null }
/** 예산을 주고받을 수 있는 조직. 없어진 조직은 보내기만 한다 */
export type MoveTarget = { id: number; name: string; parent_id: number | null; can_receive: boolean; monthly_budget_usd: string }
export type CompanyRules = { approves_budget: boolean; approves_exception: boolean; can_edit_budget: boolean; budget_move: MoveScope; can_edit_org: boolean; org_move: MoveScope }
export type CompanyItem = GuardAction & { id: number; name: string; /** 담긴 가드레일의 이름 */ guardrails: string[]; mode: ItemMode; /** 쓰고 있는 정책의 이름과 보안 예외의 수. 빼기 전에 알린다 */ used_by: string[] }
/** allowed가 비어 있으면 뺀 서버, null이면 제한하지 않는다 */
export type CompanyServer = { id: number; name: string; tools: { name: string; description: string }[]; allowed: string[] | null }
/** 재무·인사 시스템에서 받은 값과 다른 조직 */
export type SyncedEdit = { team_id: number; team: string; kind: 'budget' | 'org'; item: '월 예산' | '조직 전체 예산' | '위 조직'; synced: string | null; now: string | null; name: string; reason: string; created_at: string }
/** 모든 팀에 적용하는 전사 정책 */
export type CompanyPolicy = CompanyRules & { items: CompanyItem[]; aliases: { alias: string; is_allowed: boolean }[]; servers: CompanyServer[]; version: number; updated_at: string; edits: SyncedEdit[]; budget_synced_at: string | null; org_synced_at: string | null; /** 지금 조직도에서 고를 수 있는 이동 범위 */ scopes: ScopeChoice[] }
export type CompanyBody = CompanyRules & { items: Record<number, ItemMode>; blocked_aliases: string[]; servers: Record<number, string[] | null> }
export type PolicyRecord = { id: number; policy_id: number; policy: string; summary: string; reason: string | null; employee_no: string | null; name: string; team: string | null; created_at: string }

/** 막은 요청 하나. 질문 원문은 게이트웨이가 저장하지 않아서 시각, 업무, 종류, 개수만 있다 */
export type SecurityHit = { at: string; task_name: string | null; service: string; kinds: Record<string, number> }
/** 관리자가 판단할 일. 무엇을 올리는지는 서버의 app/security.py가 정한다 */
export type SecurityTask = {
  id: string
  type: 'info' | 'login' | 'guard'
  level: '심각' | '주의'
  title: string
  /** 팀 이름. 가드레일이면 "가드레일" */
  place: string
  at: string | null
  count: number
  month_count: number
  past_reviews: number
  /** 사번 */
  person: string | null
  /** 사번이 명단에 없으면 비어 있다 */
  account_id: number | null
  is_active: boolean
  hits: SecurityHit[]
}
/** 확인할 까닭이 있는 키. 무엇을 올리는지는 서버의 app/security_keys.py가 정한다 */
export type KeyToCheck = {
  id: number
  name: string
  team: string
  /** 직원용 키의 주인. 서비스의 키면 비어 있다 */
  employee: string | null
  expires_at: string | null
  /** 최근 30일 안에 쓴 것만 온다 */
  last_used_at: string | null
  problems: ('중지된 직원' | '만료됨' | '곧 만료' | '미사용' | '만료일 없음')[]
}
export type SecurityOverview = {
  keys: {
    working: number
    /** 최근 7일에 발급하고 폐기한 키 */
    issued: number
    revoked: number
    to_check: KeyToCheck[]
    /** updated_at이 비어 있으면 별칭에 연결한 모델이 있는데 키가 없다 */
    companies: { provider: string; updated_at: string | null }[]
  }
  tasks: SecurityTask[]
  guardrails: { name: string; checks: number; log_only: number; /** 정책에 따라 이 가드레일을 쓰는 팀 */ teams: number; all_teams: number }[]
  /** 꺼진 기본 검사와 상태. 예: 카드번호 꺼짐 */
  off_checks: string[]
  /** 최근 7일에 막거나 가린 질문과 MCP 호출의 수 */
  week: Record<Privacy | `mcp_${Privacy}`, number>
}
export type SecurityResult = '확인 완료' | '계정 중지' | '꺼진 상태 유지'
/** 처리한 일 하나. task는 처리할 때 화면에 보인 내용이다 */
export type SecurityReview = {
  id: number
  /** 개인정보 맞음·아님은 전에 남긴 기록에만 있다 */
  result: SecurityResult | '개인정보 맞음' | '개인정보 아님' | '다시 열기'
  task: SecurityTask
  reason: string | null
  /** 계정 중지의 마지막 날. 비어 있으면 풀 때까지 */
  suspended_through: string | null
  /** 비어 있으면 관리자 토큰을 쓴 프로그램이다 */
  employee_no: string | null
  name: string
  team: string | null
  created_at: string
  can_reopen: boolean
}

export type RequestSearch = { query: string; kind: string; /** 부서 이름들. 비어 있으면 전체 */ place: string[]; start: string; end: string; sort: 'id' | 'service' | 'place' | 'person' | 'model' | 'kind' | 'at'; is_down: boolean; limit: number; offset: number }
/** 고른 조건에 맞는 요청의 한 쪽 */
export type RequestPage = { total: number; requests: RequestLog[] }
/** 한 번에 받을 수 있는 가장 많은 수 */
export const REQUEST_LIMIT = 100

/** 빈 칸은 빼고, 목록은 같은 이름으로 여러 번 적는다 */
const paramsOf = (search: RequestSearch | RouteSearch) => new URLSearchParams(Object.entries(search).flatMap(([name, value]) => [value].flat().flatMap((one) => (one === '' ? [] : [[name, String(one)]]))))

export const consoleApi = {
  me: () => call<Me>('GET', '/auth/me?app=console'),
  login: (loginId: string, password: string) => call<Me>('POST', '/auth/login', { login_id: loginId, password, app: 'console' }),
  logout: () => call<void>('POST', '/auth/logout?app=console'),

  /** 로그인 시간을 처음으로 되돌린다 */
  refreshLogin: () => call<Me>('POST', '/auth/refresh?app=console'),
  /** 연결 프로그램을 승인하는 직원. 콘솔 역할이 없어도 된다 */
  connector: () => call<Connector>('GET', '/auth/tools/me'),
  approveTool: (challenge: string, deviceName: string) => call<{ code: string }>('POST', '/auth/tools/approve', { challenge, device_name: deviceName }),
  /** 소속 팀이 없으면 null */
  myUsage: () => call<MyUsage | null>('GET', '/auth/me/usage?app=console'),
  myBudgetRequests: (limit = 5) => call<MyBudgetRequest[]>('GET', `/auth/me/budget-requests?app=console&limit=${limit}`),
  sendBudgetRequest: (body: { amount_usd: string; path: PathBody; title: string; reason: string }) => call<MyBudgetRequest>('POST', '/auth/me/budget-requests?app=console', body),
  receivedBudgets: () => call<ReceivedBudget[]>('GET', '/auth/me/budget-requests/received?app=console'),
  approveReceivedBudget: (id: number) => call<ReceivedBudget>('POST', `/auth/me/budget-requests/received/${id}/approve?app=console`),
  rejectReceivedBudget: (id: number, comment: string) => call<ReceivedBudget>('POST', `/auth/me/budget-requests/received/${id}/reject?app=console`, { comment }),
  mySecurityExceptions: () => call<{ items: { id: number; name: string }[]; guardrails: ExceptionRail[]; me: Approver; suggested: Approver | null; requests: MySecurityException[] }>('GET', '/auth/me/security-exceptions?app=console'),
  sendSecurityException: (body: { item_ids: number[]; path: PathBody; start_on: string; end_on: string; title: string; reason: string }) =>
    call<MySecurityException>('POST', '/auth/me/security-exceptions?app=console', body),
  approvalGroups: () => call<ApprovalGroup[]>('GET', '/auth/me/security-exceptions/groups?app=console'),
  saveApprovalGroup: (name: string, path: PathBody) => call<null>('POST', '/auth/me/security-exceptions/groups?app=console', { name, path }),
  deleteApprovalGroup: (id: number) => call<void>('DELETE', `/auth/me/security-exceptions/groups/${id}?app=console`),
  approverTeams: () => call<ApproverTeam[]>('GET', '/auth/me/security-exceptions/teams?app=console'),
  /** 조직 번호나 찾을 글자 */
  findApprovers: (by: number | string) =>
    call<Approver[]>('GET', `/auth/me/security-exceptions/approvers?app=console&${typeof by === 'number' ? `team_id=${by}` : `q=${encodeURIComponent(by)}`}`),
  receivedExceptions: () => call<ReceivedException[]>('GET', '/auth/me/security-exceptions/received?app=console'),
  approveReceivedException: (id: number) => call<ReceivedException>('POST', `/auth/me/security-exceptions/received/${id}/approve?app=console`),
  rejectReceivedException: (id: number, comment: string) => call<ReceivedException>('POST', `/auth/me/security-exceptions/received/${id}/reject?app=console`, { comment }),
  cancelSecurityException: (id: number) => call<void>('DELETE', `/auth/me/security-exceptions/${id}?app=console`),
  cancelBudgetRequest: (id: number) => call<void>('DELETE', `/auth/me/budget-requests/${id}?app=console`),
  myPCs: () => call<ConnectedPC[]>('GET', '/auth/tools/logins'),
  disconnectPC: (id: number) => call<void>('DELETE', `/auth/tools/logins/${id}`),
  loginMethods: () => call<LoginMethods>('GET', '/auth/methods'),
  loginSettings: () => call<LoginSettings>('GET', '/login-settings'),
  setConnection: (connection: Connection) => call<LoginSettings>('PUT', '/login-settings/connection', connection),
  setLoginMethods: (isPasswordOn: boolean, isCompanyOn: boolean) => call<LoginSettings>('PUT', '/login-settings/methods', { is_password_on: isPasswordOn, is_company_on: isCompanyOn }),
  setSocial: (name: Social, connection: SocialConnection) => call<LoginSettings>('PUT', `/login-settings/socials/${name}`, connection),
  switchSocial: (name: Social, isOn: boolean) => call<LoginSettings>('PUT', `/login-settings/socials/${name}/switch`, { is_on: isOn }),
  startSocialTest: (name: Social) => call<{ url: string }>('POST', `/login-settings/socials/${name}/test`),
  startLoginTest: () => call<{ url: string }>('POST', '/login-settings/test'),
  unlinkCompanyLogin: (id: number) => call<Account>('DELETE', `/accounts/${id}/company-login`),
  accounts: () => call<Account[]>('GET', '/accounts'),
  createAccounts: (accounts: NewAccount[]) => call<(Account & { password: string | null })[]>('POST', '/accounts/batch', { accounts }),
  changeAccount: (id: number, change: Partial<Place> & { email?: string | null; is_active?: boolean; suspended_through?: string | null }) => call<Account>('PATCH', `/accounts/${id}`, change),
  /** team_ids가 null이면 각자 자기가 속한 조직을 맡는다 */
  setRoles: (body: { account_ids: number[]; role: Role; team_ids: number[] | null }) => call<Account[]>('PUT', '/accounts/roles', body),
  previewRoster: (rows: RosterRow[]) => call<RosterResult[]>('POST', '/accounts/import/preview', { rows }),
  importRoster: (rows: RosterRow[], gone: number[], renamed: number[]) => call<RosterResult[]>('POST', '/accounts/import', { rows, gone, renamed }),
  /** 전체 관리자만 할 수 있다 */
  renameTeam: (teamId: number, name: string) => call<Team>('PATCH', `/teams/${teamId}`, { name }),
  /** 아래 조직, 직원, 키, 사용 기록이 있으면 서버가 거절한다 */
  deleteTeam: (teamId: number) => call<void>('DELETE', `/teams/${teamId}`),
  previewBudgets: (rows: BudgetRow[]) => call<ImportResult[]>('POST', '/budgets/import/preview', { rows }),
  importBudgets: (rows: BudgetRow[]) => call<ImportResult[]>('POST', '/budgets/import', { rows }),
  previewOrgChart: (rows: OrgRow[]) => call<OrgResult[]>('POST', '/teams/import/preview', { rows }),
  importOrgChart: (rows: OrgRow[], gone: number[]) => call<OrgResult[]>('POST', '/teams/import', { rows, gone }),
  resetPassword: (id: number) => call<Account & { password: string }>('POST', `/accounts/${id}/reset-password`),
  positions: () => call<Position[]>('GET', '/positions'),
  createPosition: (name: string) => call<Position>('POST', '/positions', { name }),
  deletePosition: (id: number) => call<void>('DELETE', `/positions/${id}`),
  guardrails: () => call<SavedGuardrail[]>('GET', '/guardrails'),
  createGuardrail: (name: string, items: GuardrailMember[]) => call<SavedGuardrail>('POST', '/guardrails', { name, items }),
  saveGuardrail: (id: number, body: { name: string; version: number; items: GuardrailMember[]; reason: string }) => call<SavedGuardrail>('PUT', `/guardrails/${id}`, body),
  deleteGuardrail: (id: number, reason: string) => call<void>('DELETE', `/guardrails/${id}?reason=${encodeURIComponent(reason)}`),
  guardrailItems: () => call<SavedItem[]>('GET', '/guardrails/items'),
  createItems: (items: (GuardrailItem & { guardrail_id: number | null })[]) => call<SavedItem[]>('POST', '/guardrails/items', { items }),
  saveItem: (id: number, body: GuardrailItem & { version: number; reason: string }) => call<SavedItem>('PUT', `/guardrails/items/${id}`, body),
  deleteItems: (ids: number[], reason: string) => call<void>('DELETE', `/guardrails/items?${ids.map((id) => `id=${id}&`).join('')}reason=${encodeURIComponent(reason)}`),
  tryGuardrail: (text: string, items: (GuardrailItem & GuardAction)[]) => call<TrialResult>('POST', '/guardrails/try', { text, items }),
  suggestItem: (name: string, method: GuardrailItem['method'], part: 'find' | 'more' | 'skip' | 'sentence') =>
    call<{ find: string[]; skip: string[]; sentences: string[] }>('POST', '/guardrails/suggest', { name, method, part }),
  guardrailChanges: () => readAll<GuardrailRecord>('/guardrails/changes'),
  policies: (kind: PolicyKind = 'llm') => call<SavedPolicy[]>('GET', `/policies?kind=${kind}`),
  appliedPolicies: (kind: PolicyKind = 'llm') => call<AppliedPolicy[]>('GET', `/policies/applied?kind=${kind}`),
  companyPolicy: () => call<CompanyPolicy>('GET', '/company-policy'),
  saveCompanyPolicy: (body: CompanyBody, version: number, reason: string) => call<CompanyPolicy>('PUT', '/company-policy', { ...body, version, reason }),
  /** 관리자가 고친 예산이나 위 조직을 받은 값으로 되돌린다 */
  restoreSynced: (teamId: number, kind: SyncedEdit['kind'], reason: string) => call<void>('POST', `/teams/${teamId}/restore`, { kind, reason }),
  /** 신청할 때 결재경로가 필요한지 */
  approvalRules: () => call<{ budget: boolean; exception: boolean }>('GET', '/auth/me/approval-rules?app=console'),
  policyGuardrails: () => call<{ id: number; name: string }[]>('GET', '/policies/guardrails'),
  recentPolicyChanges: () => call<PolicyRecord[]>('GET', '/policies/changes?limit=30'),
  policyChanges: () => readAll<PolicyRecord>('/policies/changes'),
  createPolicy: (body: Pick<PolicyBody, 'kind' | 'name' | 'team_id'> & Partial<PolicyBody>) => call<SavedPolicy>('POST', '/policies', body),
  savePolicy: ({ id, version }: SavedPolicy, body: PolicyBody, budget: PolicyBudget | undefined, reason: string) => call<SavedPolicy>('PUT', `/policies/${id}`, { ...body, budget, version, reason }),
  orderPolicies: (ids: number[]) => call<void>('PUT', '/policies/order', { ids }),
  switchPolicy: ({ id, version }: SavedPolicy, isOn: boolean, reason: string) => call<SavedPolicy>('PUT', `/policies/${id}/switch`, { is_on: isOn, version, reason }),
  deletePolicy: (id: number, reason: string) => call<void>('DELETE', `/policies/${id}?reason=${encodeURIComponent(reason)}`),
  security: () => call<SecurityOverview>('GET', '/security'),
  securityReviews: () => readAll<SecurityReview>('/security/reviews'),
  /** 화면에 보인 데까지(seen_until) 판단한 것으로 남긴다. 계정 중지면 실제 계정도 멈춘다 */
  reviewSecurityTask: ({ id, at }: SecurityTask, result: SecurityResult, suspension?: { reason: string; suspended_through: string | null }) => call<SecurityReview>('POST', '/security/reviews', { task_id: id, seen_until: at, result, ...suspension }),
  reopenSecurityReview: (id: number) => call<SecurityReview>('POST', `/security/reviews/${id}/reopen`),
  securityExceptions: (status: SecurityException['status']) => call<SecurityException[]>('GET', `/security-exceptions?status=${status}`),
  /** 결재가 끝난 신청을 보안 관리자가 처리한다. 기간을 보내지 않으면 신청한 기간 그대로 허용한다 */
  approveSecurityException: (id: number, sendsTo: SendsTo, period?: { start: string; end: string }) =>
    call<SecurityException>('POST', `/security-exceptions/${id}/approve`, { sends_to: sendsTo, ...(period && { start_on: period.start, end_on: period.end }) }),
  rejectSecurityException: (id: number, comment: string) => call<SecurityException>('POST', `/security-exceptions/${id}/reject`, { comment }),
  stopSecurityException: (id: number) => call<SecurityException>('POST', `/security-exceptions/${id}/stop`),
  adminActions: () => readAll<AdminAction>('/admin-actions'),

  requests: () => call<RequestLog[]>('GET', `/requests?limit=${REQUEST_LIMIT}`),
  /** 내보내기 전에 작업 기록에 남긴다. 통계는 count를, 직원이 없는 통계는 is_masked를 비운다 */
  recordExport: (sent: { page: string; reason: string; file: string; count: number | null; is_masked: boolean | null; conditions: string }) => call<void>('POST', '/exports', sent),
  searchRequests: (search: RequestSearch) => call<RequestPage>('GET', `/requests/search?${paramsOf(search)}`),
  request: (id: string) => call<RequestLog>('GET', `/requests/${id}`),
  routerSettings: () => call<RouterSettings>('GET', '/router/settings'),
  setRouterSettings: (settings: RouterSettings) => call<RouterSettings>('PUT', '/router/settings', settings),
  routerSavings: () => call<RouterSavings>('GET', '/router/savings'),
  routeLogs: (search: RouteSearch) => call<RoutePage>('GET', `/router/logs?${paramsOf(search)}`),
  askModel: (model: string, text: string, items: (GuardrailItem & GuardAction)[]) => call<ModelAnswer>('POST', '/policies/ask', { model, text, items }),
  testRoute: (query: string) => call<RouteChoice>('POST', '/router/test', { query }),

  teams: () => call<Team[]>('GET', '/teams'),
  createTeam: (name: string) => call<Team>('POST', '/teams', { name }),
  /** 전체 관리자만 할 수 있다 */
  setParent: (teamId: number, parentId: number | null, reason?: string) => call<Team>('PUT', `/teams/${teamId}/parent`, { parent_id: parentId, reason }),
  /** 위 조직으로 고를 수 있는 조직. 맨 위로 옮길 수 있으면 null이 들어 있다 */
  parentChoices: (teamId: number) => call<(number | null)[]>('GET', `/teams/${teamId}/parents`),
  budgetTargets: (teamId: number) => call<MoveTarget[]>('GET', `/teams/${teamId}/budget-moves`),
  moveBudget: (fromId: number, toId: number, amount: string, reason: string) => call<void>('POST', `/teams/${fromId}/budget-moves`, { to_id: toId, amount_usd: amount, reason }),
  setOrgBudget: (teamId: number, budget: string | null, reason?: string) => call<Team>('PUT', `/teams/${teamId}/org-budget`, { org_budget_usd: budget, reason }),
  setTeamLimits: (teamId: number, limits: TeamLimits) => call<Team>('PATCH', `/teams/${teamId}/limits`, limits),
  usage: () => call<TeamUsage[]>('GET', '/usage'),
  services: () => call<Service[]>('GET', '/services'),
  /** null이면 한도를 없앤다 */
  setServiceLimit: (service: Service, limit: string | null) => call<Service>('PUT', `/teams/${service.team_id}/services/${service.id}/limit`, { monthly_limit_usd: limit }),
  /** 전체 관리자만 할 수 있다 */
  setBilling: (service: Service, billedTo: Service['billed_to']) => call<Service>('PUT', `/services/${service.id}/billing`, { billed_to: billedTo }),
  setSaving: (service: Service, saving: Saving) => call<Service>('PUT', `/services/${service.id}/saving`, saving),
  clearAnswers: (service: Service) => call<Service>('POST', `/services/${service.id}/saved-answers/clear`),
  /** 직원용 키를 받을 수 있는 직원 */
  keyOwners: () => call<KeyOwner[]>('GET', '/key-owners'),
  employeeLimits: () => call<EmployeeUsage[]>('GET', '/employee-limits'),
  /** limit이 null이면 팀의 기본 한도를 쓴다 */
  setEmployeeLimit: (employee: EmployeeUsage, limit: string | null) => call<EmployeeUsage>('PUT', `/teams/${employee.team_id}/employees/${employee.id}/limit`, { monthly_limit_usd: limit }),
  /** 한도를 따로 정하지 않은 팀원 모두에게 적용된다. null이면 없앤다 */
  setDefaultLimit: (teamId: number, limit: string | null) => call<Team>('PUT', `/teams/${teamId}/employee-limit`, { default_user_limit_usd: limit }),
  /** start부터 end까지(그날도 포함) */
  stats: (start: string, end: string, teamId?: number) => call<Stats>('GET', `/stats/usage?start=${start}&end=${end}${teamId ? `&team_id=${teamId}` : ''}`),
  /** 기간은 stats와 같다 */
  securityStats: (start: string, end: string, source: GuardSource) => call<SecurityStats>('GET', `/stats/security?start=${start}&end=${end}${source && `&source=${source}`}`),
  /** 최근 것부터 300건까지 온다. total은 전체 건수다 */
  securityHits: (filter: HitFilter, limit?: number) => call<{ total: number; hits: GuardHit[] }>('GET', `/stats/security/requests?${new URLSearchParams(Object.entries({ ...filter, limit: limit ? String(limit) : '' }).flatMap(([name, value]) => (value ? value.split('\n').map((one) => [name, one]) : [])))}`),
  budgetRequests: (status: BudgetRequest['status']) => call<BudgetRequest[]>('GET', `/budget-requests?status=${status}&limit=500`),
  /** seenLimit은 화면에서 본 지금 한도다. 그사이 바뀌었으면 서버가 거부한다 */
  approveBudgetRequest: ({ team_id, id }: BudgetRequest, amount: string, seenLimit: string | null) => call<BudgetRequest>('POST', `/teams/${team_id}/budget-requests/${id}/approve`, { approved_usd: amount, seen_limit_usd: seenLimit }),
  rejectBudgetRequest: ({ team_id, id }: BudgetRequest, comment: string) => call<BudgetRequest>('POST', `/teams/${team_id}/budget-requests/${id}/reject`, { comment }),
  usageAlerts: () => call<UsageAlert[]>('GET', '/usage-alerts'),
  budgetAlerts: () => call<BudgetAlert[]>('GET', '/budget-alerts'),

  models: () => call<Model[]>('GET', '/models'),
  createModel: (model: NewModel) => call<Model>('POST', '/models', model),
  deleteModel: ({ provider, model }: Target) => call<void>('DELETE', `/models/${provider}/${model}`),
  switchModel: ({ provider, model }: Target, isEnabled: boolean) => call<Model>('PATCH', `/models/${provider}/${model}`, { is_enabled: isEnabled }),
  /** 게이트웨이가 보고 있는 모델 상태. model은 "공급사/이름"이다 */
  modelStates: () => call<{ model: string; state: string }[]>('GET', '/gateway/models'),
  providerKeys: () => call<{ provider: string; updated_at: string }[]>('GET', '/providers'),
  setProviderKey: (provider: string, key: string) => call<{ provider: string }>('PUT', `/providers/${provider}/key`, { key }),

  aliases: () => call<Alias[]>('GET', '/aliases'),
  deleteAlias: (alias: string) => call<void>('DELETE', `/aliases/${alias}`),
  setAlias: (alias: string, { provider, model }: Target) => call<Alias>('PUT', `/aliases/${alias}`, { provider, model }),
  fallbacks: (alias: string) => call<Fallbacks[]>('GET', `/aliases/${alias}/fallbacks`),
  /** 별칭의 기본 순서를 바꾼다. 업무별 순서는 그대로 둔다 */
  setFallbacks: (alias: string, models: Target[]) => call<Fallbacks>('PUT', `/aliases/${alias}/fallbacks`, { models: models.map(({ provider, model }) => ({ provider, model })) }),

  keys: () => call<TeamKey[]>('GET', '/keys'),
  issueKey: (teamId: number, body: { name: string; account_id?: number; expires_in_days: number; allowed_aliases: string[] | null }) => call<IssuedKey>('POST', `/teams/${teamId}/keys`, body),
  setKeyLimits: (teamId: number, keyId: number, limits: KeyLimits) => call<Key>('PATCH', `/teams/${teamId}/keys/${keyId}/limits`, limits),
  rotateKey: ({ team_id, id }: TeamKey, body: { overlap_hours: number; expires_in_days: number }) => call<IssuedKey>('POST', `/teams/${team_id}/keys/${id}/rotate`, body),
  switchKey: ({ team_id, id }: TeamKey, isOn: boolean) => call<Key>('PATCH', `/teams/${team_id}/keys/${id}/enabled`, { is_enabled: isOn }),
  setToolLogin: (teamId: number, isOn: boolean) => call<Team>('PUT', `/teams/${teamId}/tool-login`, { is_on: isOn }),
  revokeKey: ({ team_id, id }: TeamKey) => call<Key>('POST', `/teams/${team_id}/keys/${id}/revoke`),

  mcpPresets: () => call<McpPreset[]>('GET', '/mcp/presets'),
  mcpServers: () => call<McpServer[]>('GET', '/mcp/servers'),
  createMcpServer: (body: {
    name: string
    display_name: string
    description?: string
    url: string
    auth_type: McpAuthType
    auth_header_name?: string
    token?: string
    credential_scope?: McpCredentialScope
    oauth_client_id?: string
    oauth_client_secret?: string
    oauth_scopes?: string
    extra_headers?: Record<string, string>
    enabled?: boolean
    timeout_ms?: number
    create_default_permission?: boolean
    denied_tools?: string[]
  }) => call<McpServer>('POST', '/mcp/servers', body),
  updateMcpServer: (
    id: number,
    body: Partial<{
      display_name: string
      description: string
      url: string
      auth_type: McpAuthType
      auth_header_name: string
      token: string
      clear_token: boolean
      credential_scope: McpCredentialScope
      oauth_client_id: string
      oauth_client_secret: string
      oauth_scopes: string
      extra_headers: Record<string, string>
      enabled: boolean
      timeout_ms: number
    }>,
  ) => call<McpServer>('PATCH', `/mcp/servers/${id}`, body),
  deleteMcpServer: (id: number) => call<void>('DELETE', `/mcp/servers/${id}`),
  syncMcpServer: (id: number) => call<McpServer>('POST', `/mcp/servers/${id}/sync`),
  mcpPermissions: () => call<McpPermission[]>('GET', '/mcp/permissions'),
  createMcpPermission: (body: {
    server_id: number
    team_id: number | null
    api_key_id: number | null
    allowed_tools: string[]
    denied_tools: string[]
    enabled: boolean
  }) => call<McpPermission>('POST', '/mcp/permissions', body),
  updateMcpPermission: (id: number, body: { allowed_tools?: string[]; denied_tools?: string[]; enabled?: boolean }) =>
    call<McpPermission>('PUT', `/mcp/permissions/${id}`, body),
  deleteMcpPermission: (id: number) => call<void>('DELETE', `/mcp/permissions/${id}`),
  mcpLogs: (limit = 40) => call<McpCallLog[]>('GET', `/mcp/logs?limit=${limit}`),
  agentRuns: (limit = 20) => call<AgentRunSummary[]>('GET', `/mcp/runs?limit=${limit}`),
  agentRun: (runId: string) => call<AgentRunDetail>('GET', `/mcp/runs/${encodeURIComponent(runId)}`),
}
