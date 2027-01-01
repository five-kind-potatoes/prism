import { Building2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { treeOf } from './approvalPath'
import { consoleApi } from './consoleApi'
import { useLoad, Waiting } from './load'

/** 고른 부서. names에는 아래 부서의 이름도 들어간다(부서 이름은 겹치지 않는다) */
export type PickedTeam = { name: string; names: string[] }

/** 고른 부서를 보이는 단추. 누르면 부서를 찾는 팝업이 열린다 */
export function TeamButton({ picked, onPick }: { picked: PickedTeam | null; onPick: (team: PickedTeam | null) => void }) {
  const [isOpen, setOpen] = useState(false)
  return (
    <>
      <button type="button" className="team-button" aria-label={`부서: ${picked?.name ?? '전체'}`} title={picked?.name} onClick={() => setOpen(true)}>
        <Building2 size={16} aria-hidden /> <span className="one-line">{picked?.name ?? '전체 부서'}</span>
      </button>
      {isOpen && <TeamPicker picked={picked} onPick={onPick} onClose={() => setOpen(false)} />}
    </>
  )
}

/** 조직도에서 부서 하나를 고르는 팝업. 누르면 바로 골라지고 닫힌다 */
function TeamPicker({ picked, onPick, onClose }: { picked: PickedTeam | null; onPick: (team: PickedTeam | null) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const teams = useLoad(consoleApi.approverTeams)
  const [text, setText] = useState('')
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const word = text.trim().toLowerCase()
  const tree = treeOf(teams.data ?? [])
  const shown = tree.filter(({ name }) => name.toLowerCase().includes(word))
  function pick(team: PickedTeam | null) {
    onPick(team)
    dialog.current?.close()
  }
  return (
    <dialog ref={dialog} className="team-picker" onClose={onClose} aria-labelledby="team-title">
      <h2 id="team-title">부서 선택</h2>
      <input type="search" aria-label="부서 검색" placeholder="부서 검색" value={text} onChange={(event) => setText(event.target.value)} />
      <div className="path-box">
        {(!teams.data || teams.error) && <Waiting {...teams} />}
        {teams.data && word && shown.length === 0 && <p className="small muted">검색 결과 없음</p>}
        <ul>
          {!word && (
            <li>
              <button type="button" aria-pressed={!picked} onClick={() => pick(null)}>
                전체 부서
              </button>
            </li>
          )}
          {shown.map(({ id, name, depth }) => (
            <li key={id} style={{ paddingLeft: word ? 0 : depth * 16 }}>
              <button type="button" aria-pressed={name === picked?.name} onClick={() => pick({ name, names: [name, ...treeOf(teams.data!, id).map((below) => below.name)] })}>
                {name}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="actions">
        <button type="button" onClick={() => dialog.current?.close()}>
          취소
        </button>
      </div>
    </dialog>
  )
}
