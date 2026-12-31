import { type ReactNode, useState } from 'react'
import type { Account, Position, Team } from './consoleApi'
import { inTree } from './orgTree'

const NONE = 'none'
/** 띄어쓰기와 대소문자가 달라도 찾는다. 맥에서 붙여 넣은 한글은 자모가 나뉘어 있어 합친다 */
const plain = (text: string) => text.normalize('NFC').replace(/\s/g, '').toLowerCase()

/** 직원을 이름, 팀, 직위로 골라 보는 칸과 고른 결과. children은 화면마다 더 거르는 칸이다 */
export function usePeopleFilter(accounts: Account[], teams: Team[], positions: Position[]) {
  const [query, setQuery] = useState('')
  /** 고른 번호. 비어 있으면 모두, NONE이면 정하지 않은 계정 */
  const [teamId, setTeamId] = useState('')
  const [positionId, setPositionId] = useState('')
  const tree = inTree(teams)
  // 본부를 고르면 아래 팀의 직원도 함께 보여준다
  const inTeam = (id: string): Account[] => {
    if (id === NONE) return accounts.filter((a) => a.team_id === null)
    const node = tree.find(({ team }) => String(team.id) === id)
    if (!node) return accounts
    const ids = new Set([node.team, ...node.below].map((team) => team.id))
    return accounts.filter((a) => a.team_id !== null && ids.has(a.team_id))
  }
  const word = plain(query)
  const shown = inTeam(teamId).filter(
    (a) => (!positionId || String(a.position_id ?? NONE) === positionId) && [a.name, a.employee_no, a.email ?? ''].some((value) => plain(value).includes(word)),
  )
  const filters = (children?: ReactNode) => (
    <>
      <input type="search" aria-label="직원 검색" placeholder="이름, 사번, 이메일 검색" value={query} onChange={(event) => setQuery(event.target.value)} />
      <select aria-label="팀 선택" value={teamId} onChange={(event) => setTeamId(event.target.value)}>
        <option value="">모든 팀</option>
        {tree.map(({ team, depth }) => (
          <option key={team.id} value={team.id}>
            {'\u3000'.repeat(depth)}
            {team.name} ({inTeam(String(team.id)).length})
          </option>
        ))}
        <option value={NONE}>팀 없음 ({inTeam(NONE).length})</option>
      </select>
      <select className="short" aria-label="직위 선택" value={positionId} onChange={(event) => setPositionId(event.target.value)}>
        <option value="">모든 직위</option>
        {positions.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
        <option value={NONE}>직위 없음</option>
      </select>
      {children}
    </>
  )
  const clear = () => (setQuery(''), setTeamId(''), setPositionId(''))
  return { shown, filters, isFiltered: Boolean(query || teamId || positionId), clear }
}
