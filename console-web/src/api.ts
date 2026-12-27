// 예산 한도 API. 응답 설명은 docs/budget-limits.md에 있다.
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
    response = await fetch(`/api/admin/budgets${path}`, {
      method,
      headers: { 'X-User-Id': String(loginId), ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    })
  } catch {
    throw new ApiError('network', '서버에 연결할 수 없습니다.')
  }
  const data = await response.json().catch(() => null)
  if (!response.ok || data === null) {
    throw new ApiError(data?.error?.code ?? 'unknown', data?.error?.message ?? '서버에 문제가 생겼습니다. 잠시 후 다시 시도해 주세요.')
  }
  return data as T
}

export const budgetApi = (loginId: number) => ({
  organizations: () => call<Organization[]>(loginId, 'GET', '/organizations'),
  users: (organizationId: number) => call<OrganizationUsers>(loginId, 'GET', `/users?organization_id=${organizationId}`),
  setOrganization: (id: number, amount: number, startMonth: string, isConfirmed: boolean) =>
    call(loginId, 'PUT', `/organizations/${id}`, {
      monthly_limit_krw: amount,
      start_month: startMonth,
      is_confirmed: isConfirmed,
    }),
  setDefault: (id: number, amount: number, isConfirmed: boolean) =>
    call(loginId, 'PUT', `/organizations/${id}/member-default`, { monthly_limit_krw: amount, is_confirmed: isConfirmed }),
  setUser: (id: number, amount: number, isConfirmed: boolean) =>
    call(loginId, 'PUT', `/users/${id}`, { monthly_limit_krw: amount, is_confirmed: isConfirmed }),
  resetUser: (id: number, isConfirmed: boolean) =>
    call(loginId, 'DELETE', `/users/${id}?is_confirmed=${isConfirmed}`),
})
