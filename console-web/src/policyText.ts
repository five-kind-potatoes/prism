import type { AppliedPolicy, SavedPolicy, Team } from './consoleApi'
import { dollars } from './format'
import { tierOf } from './RouteLogPage'

export const POLICY_HOME = '정책/정책총괄'
export const POLICY_PAGE = '정책/정책관리'
export const EVERYONE = '전 직원'
/** 이 정책에서 정하지 않으면 적용 순서에서 다음 정책의 값을 쓴다 */
export const FOLLOW = '상위 정책 따름'

export const FAST = 'prism-fast'
export const SMART = 'prism-smart'

export const targetOf = ({ team }: SavedPolicy) => team ?? EVERYONE
/** 예: 개인정보, 회사 기밀 외 1 */
const short = (names: string[]) => names.slice(0, 2).join(', ') + (names.length > 2 ? ` 외 ${names.length - 2}` : '')
export const guardText = ({ guard_mode, guardrails }: SavedPolicy) => ({ follow: FOLLOW, all: '전체', chosen: short(guardrails.map(({ name }) => name)) })[guard_mode]
export const aliasText = ({ alias_mode, aliases }: SavedPolicy) => ({ follow: FOLLOW, all: '전체', chosen: short(aliases) })[alias_mode]
/** 예: 저비용만, prism-smart, 전체 */
export const modelText = (p: SavedPolicy) => (p.alias_mode === 'chosen' && p.aliases.length === 1 && [FAST, SMART].includes(p.aliases[0]) ? `${tierOf(p.aliases[0])}만` : aliasText(p))
/** 다음 정책을 따르지 않고 이 정책에서 정한 것 */
export const settingsOf = (p: SavedPolicy) => [...(p.guard_mode === 'follow' ? [] : [`가드레일 ${guardText(p)}`]), ...(p.alias_mode === 'follow' ? [] : [`모델 ${modelText(p)}`])]
export const hasGuard = ({ guard_mode, guardrails }: SavedPolicy, id: number) => guard_mode === 'all' || guardrails.some((g) => g.id === id)
export const hasAlias = ({ alias_mode, aliases }: SavedPolicy, alias: string) => alias_mode === 'all' || aliases.includes(alias)

/** 회사 전체의 한 달 예산. 맨 위 조직마다 아래까지 합친 예산이 있으면 그것을, 없으면 팀 예산을 더한다 */
export function companyBudget(teams: Team[]): number {
  const total = (team: Team): number => (team.org_budget_usd !== null ? Number(team.org_budget_usd) : Number(team.monthly_budget_usd) + teams.filter((t) => t.parent_id === team.id).reduce((sum, t) => sum + total(t), 0))
  return teams.filter((t) => !teams.some(({ id }) => id === t.parent_id)).reduce((sum, t) => sum + total(t), 0)
}
export const budgetOfTeam = (team: Team) => Number(team.org_budget_usd ?? team.monthly_budget_usd)
/** 정책에 보일 예산. 예산 화면과 같은 값이다 */
export function budgetText({ team_id }: SavedPolicy, teams: Team[]): string {
  const team = teams.find(({ id }) => id === team_id)
  return dollars(team ? budgetOfTeam(team) : companyBudget(teams))
}

export type Problem = { key: string; text: string; about: string; policy: number }
/** 켜 둔 정책에서 관리자가 확인할 것. 저장을 막지는 않는다 */
export function problemsOf(policies: SavedPolicy[], applied: AppliedPolicy[], teams: Team[], guards: { id: number; name: string }[]): Problem[] {
  const on = policies.filter((p) => p.is_on)
  const find = (id: number) => policies.find((p) => p.id === id)
  return [
    ...on.flatMap((p) => {
      const left = p.guard_mode === 'chosen' ? guards.filter((g) => !hasGuard(p, g.id)) : []
      return left.length ? [{ key: `guard-${p.id}`, text: p.name, about: `가드레일 제외: ${short(left.map(({ name }) => name))}`, policy: p.id }] : []
    }),
    ...on
      .filter((p) => !p.is_base && p.guard_mode === 'follow' && p.alias_mode === 'follow')
      .map((p) => ({ key: `empty-${p.id}`, text: p.name, about: '정한 설정 없음', policy: p.id })),
    ...on.flatMap((p) => {
      const mine = applied.find((a) => a.team_id === p.team_id)
      const first = mine && find(mine.policy_ids[0])
      const isHidden = mine && first?.is_first && ((p.guard_mode !== 'follow' && mine.guard_policy_id === first.id) || (p.alias_mode !== 'follow' && mine.alias_policy_id === first.id))
      return isHidden ? [{ key: `first-${p.id}`, text: p.name, about: `우선 적용 정책에 가려짐: ${first.name}`, policy: p.id }] : []
    }),
    // 예산을 많이 쓰면 바꿀 모델을 정책이 막으면, 게이트웨이는 원래 모델을 계속 쓴다
    ...applied.flatMap((a) => {
      const team = teams.find(({ id }) => id === a.team_id)
      const policy = find(a.alias_policy_id)
      const alias = team?.on_limit === 'downgrade' ? team.low_cost_alias : null
      return alias && policy && !hasAlias(policy, alias) ? [{ key: `low-${a.team_id}`, text: a.team, about: `예산 초과 시 전환할 모델 미허용: ${alias}`, policy: policy.id }] : []
    }),
  ]
}
