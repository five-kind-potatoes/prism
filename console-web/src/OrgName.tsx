import { Building2, ChevronRight, Folder, Users } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { inTree, type Node, type Place } from './orgTree'

/** 조직이 이보다 많으면 접은 채로 시작한다 */
export const MANY_TEAMS = 50

/** 접고 펼 수 있는 조직도. isStartClosed면 맨 위 조직의 바로 아래까지만 편 채로 시작한다 */
export function useOrgTree<T extends Place>(teams: T[], isStartClosed = false) {
  const tree = inTree(teams)
  // 모두 접어도 맨 위 조직의 바로 아래(본부)까지는 보이게 한다
  const parents = tree.filter(({ below, depth }) => below.length > 0 && depth > 0).map(({ team }) => team.id)
  /** 접은 조직의 번호. 아직 누르지 않았으면 null */
  const [touched, setTouched] = useState<ReadonlySet<number> | null>(null)
  const closed = touched ?? new Set(isStartClosed ? parents : [])
  const hidden = new Set(tree.filter(({ team }) => closed.has(team.id)).flatMap(({ below }) => below.map(({ id }) => id)))
  function toggle(id: number) {
    const next = new Set(closed)
    if (!next.delete(id)) next.add(id)
    setTouched(next)
  }
  const isAnyClosed = parents.some((id) => closed.has(id))
  const toggleAll = parents.length > 0 && (
    <button className="link" onClick={() => setTouched(new Set(isAnyClosed ? [] : parents))}>
      {isAnyClosed ? '모두 펼치기' : '모두 접기'}
    </button>
  )
  return { tree, shown: tree.filter(({ team }) => !hidden.has(team.id)), closed, toggle, toggleAll }
}

type Props = { node: Node<Place>; isClosed: boolean; onToggle?: () => void; children?: ReactNode }
/** 조직도 한 줄의 이름 칸. 세로선과 접기 단추를 함께 그린다. onToggle이 없으면 접을 수 없다 */
export function OrgName({ node: { team, depth, below, rails }, isClosed, onToggle, children = <span>{team.name}</span> }: Props) {
  const Icon = depth === 0 && below.length > 0 ? Building2 : below.length > 0 ? Folder : Users
  return (
    <div className="org-name">
      {rails.slice(1).map((isOn, i) => (
        <i key={i} className={`org-rail ${isOn ? 'on' : ''} ${i === depth - 1 ? 'turn' : ''}`} aria-hidden />
      ))}
      {below.length > 0 && onToggle ? (
        <button className="icon" aria-expanded={!isClosed} aria-label={`${team.name} 아래 조직 ${isClosed ? '펼치기' : '접기'}`} onClick={onToggle}>
          <ChevronRight size={16} aria-hidden />
        </button>
      ) : (
        <i className="org-leaf" aria-hidden />
      )}
      <Icon size={16} aria-hidden />
      {children}
      {below.length > 0 && (
        <span className="tag" title={`아래 조직 ${below.length}개`}>
          {below.length}
        </span>
      )}
    </div>
  )
}
