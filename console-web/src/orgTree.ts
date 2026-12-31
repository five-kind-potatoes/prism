import type { Team } from './consoleApi'

export type Place = Pick<Team, 'id' | 'name' | 'parent_id'>
/** 위 조직 바로 아래에 그 팀들이 오게 늘어놓는다. 위 조직을 볼 수 없으면 맨 위에 둔다 */
export function inTree<T extends Place>(teams: T[]): { team: T; depth: number }[] {
  const ids = new Set(teams.map(({ id }) => id))
  const under = (parent: number | null, depth: number): { team: T; depth: number }[] =>
    teams.filter((t) => (t.parent_id !== null && ids.has(t.parent_id) ? t.parent_id : null) === parent).flatMap((team) => [{ team, depth }, ...under(team.id, depth + 1)])
  return under(null, 0)
}
