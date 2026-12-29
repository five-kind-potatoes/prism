// 콘솔 API. 응답 설명은 docs/의 home.md, budget-limits.md, budget-requests.md, high-tier-requests.md에 있다.
export type LimitStep = 0 | 80 | 90 | 100

export type Organization = {
  organization_id: number
  parent_id: number | null
  name: string
  monthly_limit_krw: number | null
  start_month: string | null
  used_krw: number
  usage_percent: number | null
  limit_step: LimitStep
  allocated_krw: number
  unallocated_krw: number | null
  scheduled: { start_month: string; monthly_limit_krw: number }[]
}

export type User = {
  user_id: number
  name: string
  monthly_limit_krw: number | null
  source: 'user' | 'member_default' | null
  used_krw: number
  usage_percent: number | null
  limit_step: LimitStep
}

export type OrganizationUsers = {
  organization: {
    organization_id: number
    name: string
    monthly_limit_krw: number | null
    member_default_krw: number | null
  }
  users: User[]
}

export type RequestStatus = 'pending' | 'approved' | 'rejected' | 'canceled'
type ApproverRole = 'team_lead' | 'admin'

/** 모든 신청에 있는 것 */
export type ApprovalRequest = {
  request_id: number
  user_id: number
  user_name: string
  organization_id: number
  organization_name: string
  reason: string
  status: RequestStatus
  created_at: string
  closed_at: string | null
  approver_role: ApproverRole | null
  is_my_turn: boolean
  monthly_limit_krw: number | null
  average_used_krw: number | null
  steps: {
    approver_role: ApproverRole
    status: 'pending' | 'approved' | 'rejected' | 'handed_over'
    decided_by_name: string | null
    comment: string | null
    decided_at: string | null
  }[]
}

export type BudgetRequest = ApprovalRequest & {
  requested_amount_krw: number
  approved_amount_krw: number | null
  period: 'this_month' | 'permanent'
  ends_on: string | null
  used_krw: number
  usage_percent: number | null
  limit_step: LimitStep
  team_limit_name: string | null
  team_left_krw: number | null
  max_increase_krw: number | null
}

export type HighTierRequest = ApprovalRequest & {
  work_category: string
  work_name: string
  requested_ends_on: string
  previous_ends_on: string | null
  ends_on: string | null
  extra_cost_krw: number | null
  is_high_tier_on: boolean
}

/** 처리할 일 하나. 뒤의 네 값은 종류에 맞는 것만 들어 있다 */
export type Task = {
  kind: 'budget' | 'high_tier'
  request_id: number
  user_name: string
  organization_name: string
  created_at: string
  amount_krw: number | null
  period: BudgetRequest['period'] | null
  work_name: string | null
  requested_ends_on: string | null
}

export type HomeBudget = { month: string; total: Organization; organizations: Organization[] }

/** 새로 생긴 일 하나. 종류에 맞는 값만 들어 있다 */
export type HomeEvent = { day: string; at: string } & (
  | { kind: 'model_error'; model: string; count: number; fallback_count: number }
  | { kind: 'limit_reached'; organization_id: number; organization_name: string; limit_step: LimitStep; monthly_limit_krw: number; used_krw: number }
  | { kind: 'spending_spike'; used_krw: number; average_krw: number }
)
export type HomeEvents = { since: string; until: string; events: HomeEvent[] }

export type GatewayDay = { day: string; requests: number; used_krw: number; failed: number; failed_percent: number | null }
type GatewayPeriod = {
  requests: number
  failed: number
  failed_percent: number | null
  fallback_percent: number | null
  average_latency_ms: number | null
  input_tokens: number
  output_tokens: number
  used_krw: number
}
export type Gateway = {
  start: string
  end: string
  days: GatewayDay[]
  previous_days: GatewayDay[]
  current: GatewayPeriod
  previous: GatewayPeriod
  models: { name: string; requests: number; used_krw: number; percent: number }[] | null
}

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

async function call<T>(loginId: number, method: string, path: string, body?: object): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api/admin${path}`, {
      method,
      headers: { 'X-User-Id': String(loginId), ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    })
  } catch {
    throw new ApiError('network', '서버에 연결할 수 없습니다.')
  }
  const data = await response.json().catch(() => null)
  if (!response.ok || (data === null && response.status !== 204)) {
    throw new ApiError(data?.error?.code ?? 'unknown', data?.error?.message ?? '서버에 문제가 생겼습니다. 잠시 후 다시 시도해 주세요.')
  }
  return data as T
}

const filters = (status: string, organizationId: string) =>
  new URLSearchParams({ ...(status && { status }), ...(organizationId && { organization_id: organizationId }) })

export const homeApi = (loginId: number) => ({
  tasks: () => call<Task[]>(loginId, 'GET', '/home/tasks'),
  budget: () => call<HomeBudget>(loginId, 'GET', '/home/budget'),
  events: () => call<HomeEvents>(loginId, 'GET', '/home/events'),
  checkEvents: (until: string) => call(loginId, 'POST', '/home/events/check', { until }),
  gateway: () => call<Gateway>(loginId, 'GET', '/home/gateway'),
})

export const budgetApi = (loginId: number) => ({
  organizations: () => call<Organization[]>(loginId, 'GET', '/budgets/organizations'),
  users: (organizationId: number) => call<OrganizationUsers>(loginId, 'GET', `/budgets/users?organization_id=${organizationId}`),
  setOrganization: (id: number, amount: number, startMonth: string, isConfirmed: boolean) =>
    call(loginId, 'PUT', `/budgets/organizations/${id}`, {
      monthly_limit_krw: amount,
      start_month: startMonth,
      is_confirmed: isConfirmed,
    }),
  setDefault: (id: number, amount: number, isConfirmed: boolean) =>
    call(loginId, 'PUT', `/budgets/organizations/${id}/member-default`, { monthly_limit_krw: amount, is_confirmed: isConfirmed }),
  setUser: (id: number, amount: number, isConfirmed: boolean) =>
    call(loginId, 'PUT', `/budgets/users/${id}`, { monthly_limit_krw: amount, is_confirmed: isConfirmed }),
  resetUser: (id: number, isConfirmed: boolean) =>
    call(loginId, 'DELETE', `/budgets/users/${id}?is_confirmed=${isConfirmed}`),
  requests: (status: string, organizationId: string) => call<BudgetRequest[]>(loginId, 'GET', `/budget-requests?${filters(status, organizationId)}`),
  request: (id: number) => call<BudgetRequest>(loginId, 'GET', `/budget-requests/${id}`),
  approve: (id: number, amount: number, comment: string, isHandover: boolean) =>
    call<BudgetRequest>(loginId, 'POST', `/budget-requests/${id}/approve`, { approved_amount_krw: amount, comment, is_handover: isHandover }),
  reject: (id: number, reason: string) => call<BudgetRequest>(loginId, 'POST', `/budget-requests/${id}/reject`, { reason }),
})

export const highTierApi = (loginId: number) => ({
  requests: (status: string, organizationId: string) => call<HighTierRequest[]>(loginId, 'GET', `/high-tier-requests?${filters(status, organizationId)}`),
  request: (id: number) => call<HighTierRequest>(loginId, 'GET', `/high-tier-requests/${id}`),
  approve: (id: number, endsOn: string, comment: string) =>
    call<HighTierRequest>(loginId, 'POST', `/high-tier-requests/${id}/approve`, { ends_on: endsOn, comment }),
  reject: (id: number, reason: string) => call<HighTierRequest>(loginId, 'POST', `/high-tier-requests/${id}/reject`, { reason }),
})
