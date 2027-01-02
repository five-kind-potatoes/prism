import { type ReactNode, useState } from 'react'
import type { Account, Position, Team } from './consoleApi'
import { type PickedTeam, TeamButton } from './TeamPicker'

const NONE = 'none'
/** 띄어쓰기와 대소문자가 달라도 찾는다. 맥에서 붙여 넣은 한글은 자모가 나뉘어 있어 합친다 */
const plain = (text: string) => text.normalize('NFC').replace(/\s/g, '').toLowerCase()

/** 직원을 이름, 팀, 직위로 골라 보는 칸과 고른 결과. children은 화면마다 더 거르는 칸이다 */
export function usePeopleFilter(accounts: Account[], teams: Team[], positions: Position[]) {
  const [query, setQuery] = useState('')
  /** 본부를 고르면 아래 팀의 직원도 함께 보여준다 */
  const [team, setTeam] = useState<PickedTeam | null>(null)
  const [positionId, setPositionId] = useState('')
  const word = plain(query)
  const names = new Set(team?.names)
  const inTeam = (name: string | null) => !team || (names.size ? name !== null && names.has(name) : name === null)
  const shown = accounts.filter(
    (a) => inTeam(a.team) && (!positionId || String(a.position_id ?? NONE) === positionId) && [a.name, a.employee_no, a.email ?? ''].some((value) => plain(value).includes(word)),
  )
  const filters = (children?: ReactNode) => (
    <>
      <input type="search" aria-label="직원 검색" placeholder="이름, 사번, 이메일 검색" value={query} onChange={(event) => setQuery(event.target.value)} />
      <TeamButton label="팀" all="모든 팀" none="팀 없음" teams={teams} picked={team} onPick={setTeam} />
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
  const clear = () => (setQuery(''), setTeam(null), setPositionId(''))
  /** 찾는 조건. 바뀌면 목록이 첫 쪽으로 간다 */
  const search = [word, team?.name, positionId].join('|')
  return { shown, filters, search, isFiltered: Boolean(query || team || positionId), clear }
}
