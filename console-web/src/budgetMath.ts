import type { EmployeeUsage, Service, Team, TeamUsage } from './consoleApi'
import { dollars } from './format'
import { stepOf } from './Meter'

/** 예산이 0이면 비율이 없다. 다 쓴 것으로 본다 */
export const percentOf = ({ used_percent }: TeamUsage) => used_percent ?? 100
/** 예산에 가까운 팀부터 */
export const byPercent = (usage: TeamUsage[]) => [...usage].sort((a, b) => percentOf(b) - percentOf(a) || Number(b.used_usd) - Number(a.used_usd))

export type Limited = Pick<Service, 'name' | 'monthly_limit_usd' | 'used_usd' | 'used_percent'> | EmployeeUsage
/** 실제로 적용되는 한도. 직원은 따로 정하지 않았으면 팀의 기본 한도다 */
export const limitOf = (item: Limited) => ('limit_usd' in item ? item.limit_usd : item.monthly_limit_usd)
/** 한도가 0이면 비율이 없다. 다 쓴 것으로 본다. 한도가 없으면 null이다 */
export const limitPercent = (item: Limited) => (limitOf(item) === null ? null : (item.used_percent ?? 100))
/** 한도에 가까운 것부터. 한도가 없으면 많이 쓴 것부터 뒤에 둔다 */
export const byLimit = <T extends Limited>(items: T[]) => [...items].sort((a, b) => (limitPercent(b) ?? -1) - (limitPercent(a) ?? -1) || Number(b.used_usd) - Number(a.used_usd))

/** 더 쓸 수 있는 금액과, 그 금액을 정하는 예산이나 한도의 이름. 아무것도 막지 않으면 null이다 */
export type Left = { usd: number; by: string } | null
/** 하나라도 다 쓰면 막히므로 적게 남은 쪽이 적용된다 */
export const tighter = (own: Left, above: Left): Left => (own && above ? (above.usd < own.usd ? above : own) : (own ?? above))
export const limitLeft = (item: Limited): Left => {
  const limit = limitOf(item)
  return limit === null ? null : { usd: Number(limit) - Number(item.used_usd), by: `${item.name} 한도` }
}

/** 직원용 키를 모아 둔 서비스. 서버의 app/teams.py와 같다. 항상 키 주인의 팀이 비용을 낸다 */
export const EMPLOYEE_SERVICE = '직원용 키'
/** 운영하는 팀이 아니라 질문한 직원의 팀이 비용을 내는 서비스 */
export const isShared = (s: Service) => s.billed_to === 'user_team' || s.name === EMPLOYEE_SERVICE

/** 예산 화면의 조직 하나 */
export type Org = {
  id: number
  name: string
  parent_id: number | null
  team: Team
  usage: TeamUsage
  services: Service[]
  people: EmployeeUsage[]
  /** 아래까지 합친 예산으로 보는 조직. 아니면 팀 예산 하나만 본다 */
  isOrg: boolean
  /** 이 조직이 직접 쓰는 돈이 있을 수 있는지. 합계만 보려고 만든 본부와 회사는 없다 */
  hasOwn: boolean
  /** 목록에 보이는 금액. 예산을 정하지 않은 조직은 budget이 null이다 */
  used: string
  budget: string | null
  percent: number | null
  /** 위에서 막는 것 */
  above: Left
  /** 이 조직이 직접 쓰는 돈에 걸리는 것. 자기 팀 예산과 위의 예산 */
  ownLeft: Left
  left: Left
  /** 80%부터 표시한다. 합계와 팀 예산 가운데 더 많이 쓴 쪽 */
  step: ReturnType<typeof stepOf>
}

export function toOrg(team: Team, usage: TeamUsage, services: Service[], employees: EmployeeUsage[]): Org {
  const mine = services.filter((s) => s.team_id === team.id)
  const people = employees.filter((e) => e.team_id === team.id)
  // 아래 조직이 있거나 조직 전체 예산을 정한 곳은 합계로 본다
  const isOrg = usage.below > 0 || usage.org_budget_usd !== null
  const hasOwn = !isOrg || usage.below === 0 || mine.some((s) => !isShared(s)) || people.length > 0 || Number(usage.used_usd) > 0
  const above: Left = usage.org_left_usd === null ? null : { usd: Number(usage.org_left_usd), by: `${usage.org_left_by} 전체 예산` }
  // ‘알림만’인 팀의 예산은 막지 않는다
  const ownLeft = tighter(team.on_limit === 'notify' ? null : { usd: Number(usage.monthly_budget_usd) - Number(usage.used_usd), by: `${team.name} 예산` }, above)
  const orgPercent = usage.org_budget_usd === null ? null : (usage.org_used_percent ?? 100)
  const percent = isOrg ? orgPercent : percentOf(usage)
  return {
    id: team.id,
    name: team.name,
    parent_id: team.parent_id,
    team,
    usage,
    services: mine,
    people,
    isOrg,
    hasOwn,
    used: isOrg ? usage.org_used_usd : usage.used_usd,
    budget: isOrg ? usage.org_budget_usd : usage.monthly_budget_usd,
    percent,
    above,
    ownLeft,
    left: isOrg ? above : ownLeft,
    step: stepOf(Math.max(percent ?? 0, hasOwn ? percentOf(usage) : 0)),
  }
}

/** 이 조직이 직접 쓸 예산과 바로 아래 조직에 나눠 준 예산의 합계. 예산을 정하지 않은 본부는 그 아래를 더한다 */
export function handedOut(org: Org, orgs: Org[]): number {
  const children = orgs.filter(({ parent_id }) => parent_id === org.id)
  const total = children.reduce((sum, child) => sum + budgetOf(child, orgs), org.hasOwn ? Number(org.usage.monthly_budget_usd) : 0)
  return Number(total.toFixed(6)) // 0.1 + 0.2가 0.3보다 커져 넘은 것으로 보이지 않게 한다
}
export const budgetOf = (org: Org, orgs: Org[]) => (org.usage.org_budget_usd !== null ? Number(org.usage.org_budget_usd) : handedOut(org, orgs))

/** 팀원 기본 한도로 추천하는 금액. 사람마다 쓰는 양이 달라 똑같이 나눈 금액의 2배로 하고, 팀 예산은 넘지 않는다 */
export function suggestLimit({ usage, services, people }: Org): { usd: number; why: string } | null {
  // 서비스에 따로 정한 한도는 직원이 쓰지 못하는 몫으로 본다
  const forServices = services.reduce((sum, s) => sum + (isShared(s) ? 0 : Number(s.monthly_limit_usd ?? 0)), 0)
  const forPeople = Number(usage.monthly_budget_usd) - forServices
  if (people.length === 0 || forPeople <= 0) return null
  const usd = Math.min(forPeople, (forPeople * 2) / people.length)
  const rounded = usd >= 1 ? Math.floor(usd) : Math.floor(usd * 100) / 100
  if (rounded === 0) return null
  const from = forServices > 0 ? `서비스 한도 ${dollars(forServices)}를 뺀 ${dollars(forPeople)}` : `예산 ${dollars(forPeople)}`
  return { usd: rounded, why: people.length > 2 ? `${from}를 ${people.length}명이 똑같이 나눈 금액의 2배예요.` : `직원이 ${people.length}명이라 ${from}까지 쓸 수 있게 해요.` }
}

export const leftText = (left: Left, freeText = '제한 없음') => (left === null ? freeText : left.usd <= 0 ? '막힘' : dollars(left.usd))
