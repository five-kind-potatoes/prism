import { ChevronRight } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { MANY_TEAMS } from './OrgName'
import { inTree, type Place } from './orgTree'

type Props<T> = {
  teams: T[]
  /** 이미 고른 부서. 처음에 그 자리까지 펼친다 */
  pickedIds: number[]
  /** 적으면 접힌 곳까지 찾아 이름이 맞는 부서만 보인다 */
  word?: string
  /** 부서 한 줄. 고르는 단추나 체크 칸 */
  row: (team: T) => ReactNode
  /** 맨 위에 더 두는 줄 */
  children?: ReactNode
}

/** 부서를 고르는 조직도. 앞의 화살표는 아래 부서를 접고 펼치기만 한다 */
export function TeamTree<T extends Place>({ teams, pickedIds, word = '', row, children }: Props<T>) {
  const list = useRef<HTMLUListElement>(null)
  const tree = inTree(teams)
  /** 접은 부서의 번호. 많으면 맨 위 조직의 바로 아래까지만 편다 */
  const [closed, setClosed] = useState<ReadonlySet<number>>(
    () => new Set(teams.length > MANY_TEAMS ? tree.filter(({ depth, below }) => depth > 0 && below.length > 0 && !below.some(({ id }) => pickedIds.includes(id))).map(({ team }) => team.id) : []),
  )
  useEffect(() => {
    // 창까지 움직이지 않게 목록 안에서만 내린다
    const box = list.current?.parentElement
    const found = list.current?.querySelector('[aria-pressed=true], input:checked')
    if (box && found) box.scrollTop += found.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 2
  }, [])
  const hidden = new Set(tree.filter(({ team }) => closed.has(team.id)).flatMap(({ below }) => below.map(({ id }) => id)))
  const shown = tree.filter(({ team }) => (word ? team.name.toLowerCase().includes(word) : !hidden.has(team.id)))
  const hasFold = !word && tree.some(({ below }) => below.length > 0)
  function toggle(id: number) {
    const next = new Set(closed)
    if (!next.delete(id)) next.add(id)
    setClosed(next)
  }
  return (
    <ul ref={list} className="team-tree">
      {children}
      {shown.map(({ team, depth, below }) => (
        <li key={team.id} style={{ paddingLeft: word ? 0 : depth * 16 }}>
          {hasFold &&
            (below.length > 0 ? (
              <button type="button" className="team-fold" aria-expanded={!closed.has(team.id)} aria-label={`${team.name} 아래 부서 ${closed.has(team.id) ? '펼치기' : '접기'}`} onClick={() => toggle(team.id)}>
                <ChevronRight size={16} aria-hidden />
              </button>
            ) : (
              <i className="team-leaf" aria-hidden />
            ))}
          {row(team)}
        </li>
      ))}
    </ul>
  )
}
