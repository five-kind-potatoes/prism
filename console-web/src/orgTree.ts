import type { Team } from './consoleApi'

export type Place = Pick<Team, 'id' | 'name' | 'parent_id'>
/** below는 이 조직의 아래 조직 모두. rails는 단계마다 아래에 같은 단계의 조직이 더 있는지로, 세로선을 이어 그릴 때 쓴다 */
export type Node<T> = { team: T; depth: number; below: T[]; rails: boolean[] }

/** 위 조직 바로 아래에 그 팀들이 오게 늘어놓는다. 위 조직을 볼 수 없으면 맨 위에 둔다 */
export function inTree<T extends Place>(teams: T[]): Node<T>[] {
  const ids = new Set(teams.map(({ id }) => id))
  const under = (parent: number | null, rails: boolean[]): Node<T>[] => {
    const here = teams.filter((t) => (t.parent_id !== null && ids.has(t.parent_id) ? t.parent_id : null) === parent)
    return here.flatMap((team, index) => {
      const mine = [...rails, index < here.length - 1]
      const below = under(team.id, mine)
      return [{ team, depth: rails.length, below: below.map((node) => node.team), rails: mine }, ...below]
    })
  }
  return under(null, [])
}
