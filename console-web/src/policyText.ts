import type { AppliedPolicy, CompanyPolicy, SavedPolicy, SyncedEdit, Team } from './consoleApi'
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
/** 회사 기준은 언제나 검사하고, 정책은 더하기만 한다. 기본 정책의 all은 더한 것이 없다는 뜻이다 */
export const COMPANY = '회사 기준'
export const guardText = ({ is_base, guard_mode, guardrails }: SavedPolicy) => ({ follow: FOLLOW, all: is_base ? COMPANY : `${COMPANY} + 전체`, chosen: `${COMPANY} + ${short(guardrails.map(({ name }) => name))}` })[guard_mode]
export const aliasText = ({ alias_mode, aliases }: SavedPolicy) => ({ follow: FOLLOW, all: '전체', chosen: short(aliases) })[alias_mode]
/** 예: 저비용만, prism-smart, 전체 */
export const modelText = (p: SavedPolicy) => (p.alias_mode === 'chosen' && p.aliases.length === 1 && [FAST, SMART].includes(p.aliases[0]) ? `${tierOf(p.aliases[0])}만` : aliasText(p))
/** 다음 정책을 따르지 않고 이 정책에서 정한 것 */
export const settingsOf = (p: SavedPolicy) => [...(p.guard_mode === 'follow' ? [] : [guardText(p)]), ...(p.alias_mode === 'follow' ? [] : [`모델 ${modelText(p)}`])]
/** 정책이 이 가드레일을 회사 기준에 더하는지 */
export const hasGuard = ({ is_base, guard_mode, guardrails }: SavedPolicy, id: number) => (guard_mode === 'all' ? !is_base : guardrails.some((g) => g.id === id))
/** 가드레일에 담긴 것 중 팀이 더할 수 있는 검사 항목이 있는지 */
export const canAdd = (company: CompanyPolicy, name: string) => company.items.some((i) => i.mode === 'team' && i.guardrails.includes(name))
export const isCompanyGuard = (company: CompanyPolicy, name: string) => company.items.some((i) => i.mode === 'always' && i.guardrails.includes(name))

/** 정책관리에서 마지막으로 본 탭. 정책 설정에서 돌아오면 그 탭이 그대로 열린다 */
export const shown: { tab: 'company' | 'llm' } = { tab: 'company' }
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

/** 연동으로 받은 값이나 지금 값 */
export const syncedText = (edit: SyncedEdit, side: 'synced' | 'now') => (edit.kind === 'org' ? (edit[side] ?? '없음(맨 위)') : edit[side] === null ? '안 정함' : dollars(edit[side]))

export type Problem = { key: string; text: string; about: string; /** 없으면 전사 정책에서 고친다 */ policy?: number }
/** 켜 둔 정책에서 관리자가 확인할 것. 저장을 막지는 않는다 */
export function problemsOf(policies: SavedPolicy[], applied: AppliedPolicy[], teams: Team[], company: CompanyPolicy): Problem[] {
  const isBlocked = (alias: string) => company.aliases.some((a) => a.alias === alias && !a.is_allowed)
  const on = policies.filter((p) => p.is_on)
  const find = (id: number) => policies.find((p) => p.id === id)
  return [
    ...on.flatMap((p) => {
      const blocked = p.alias_mode === 'chosen' ? p.aliases.filter(isBlocked) : []
      return blocked.length ? [{ key: `alias-${p.id}`, text: p.name, about: `회사에서 막은 모델 선택: ${short(blocked)}`, policy: p.id }] : []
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
      return alias && policy && (isBlocked(alias) || !hasAlias(policy, alias)) ? [{ key: `low-${a.team_id}`, text: a.team, about: `예산 초과 시 전환할 모델 미허용: ${alias}`, policy: policy.id }] : []
    }),
    ...company.edits.map((e) => ({ key: `edit-${e.team_id}-${e.item}`, text: e.team, about: `${e.item}: ${syncedText(e, 'synced')} → ${syncedText(e, 'now')}` })),
  ]
}
