import { Building2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { treeOf } from './approvalPath'
import { type ApproverTeam, consoleApi } from './consoleApi'
import { useLoad, Waiting } from './load'
import { TeamTree } from './TeamTree'

/** 고른 부서. names에는 아래 부서의 이름도 들어간다(부서 이름은 겹치지 않는다) */
export type PickedTeam = { name: string; names: string[] }

type Props = {
  picked: PickedTeam | null
  onPick: (team: PickedTeam | null, id: number | null) => void
  /** 단추의 이름 */
  label?: string
  /** 부서를 고르지 않았을 때의 이름 */
  all?: string
  /** 부서가 없는 것도 고르게 할 때의 이름. 고르면 names가 비어 있다 */
  none?: string
  /** 화면이 이미 읽은 조직. 없으면 팝업을 열 때 읽는다 */
  teams?: ApproverTeam[]
}

/** 고른 부서를 보이는 단추. 누르면 부서를 찾는 팝업이 열린다 */
export function TeamButton({ label = '부서', all = '전체 부서', disabled, ...props }: Props & { disabled?: boolean }) {
  const [isOpen, setOpen] = useState(false)
  const name = props.picked?.name ?? all
  return (
    <>
      <button type="button" className="team-button" aria-label={`${label}: ${name}`} title={props.picked?.name} disabled={disabled} onClick={() => setOpen(true)}>
        <Building2 size={16} aria-hidden /> <span className="one-line">{name}</span>
      </button>
      {/* 단추가 입력 폼이나 label 안에 있어도 팝업에서 누른 것이 그쪽으로 가지 않게 body에 그린다 */}
      {isOpen && createPortal(<TeamPicker {...props} all={all} onClose={() => setOpen(false)} />, document.body)}
    </>
  )
}

/** 조직도에서 부서 하나를 고르는 팝업. 누르면 바로 골라지고 닫힌다 */
function TeamPicker({ picked, onPick, all, none, teams: known, onClose }: Props & { all: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const teams = useLoad(known ? async () => known : consoleApi.approverTeams)
  const [text, setText] = useState('')
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const word = text.trim().toLowerCase()
  const isFound = teams.data?.some(({ name }) => name.toLowerCase().includes(word))
  const pickedId = teams.data?.find(({ name }) => name === picked?.name)?.id ?? null
  function pick(team: PickedTeam | null, id: number | null) {
    onPick(team, id)
    dialog.current?.close()
  }
  return (
    <dialog ref={dialog} className="team-picker" onClose={onClose} aria-labelledby="team-title">
      <h2 id="team-title">부서 선택</h2>
      <input type="search" aria-label="부서 검색" placeholder="부서 검색" value={text} onChange={(event) => setText(event.target.value)} />
      <div className="path-box">
        {(!teams.data || teams.error) && <Waiting {...teams} />}
        {teams.data && word && !isFound && !all.includes(text.trim()) && !none?.includes(text.trim()) && <p className="small muted">검색 결과 없음</p>}
        {teams.data && (
          <TeamTree
            teams={teams.data}
            pickedIds={pickedId === null ? [] : [pickedId]}
            word={word}
            row={({ id, name }) => (
              <button type="button" aria-pressed={id === pickedId} onClick={() => pick({ name, names: [name, ...treeOf(teams.data!, id).map((below) => below.name)] }, id)}>
                {name}
              </button>
            )}
          >
            {all.includes(text.trim()) && (
              <li>
                <button type="button" aria-pressed={!picked} onClick={() => pick(null, null)}>
                  {all}
                </button>
              </li>
            )}
            {none?.includes(text.trim()) && (
              <li>
                <button type="button" aria-pressed={picked?.name === none} onClick={() => pick({ name: none, names: [] }, null)}>
                  {none}
                </button>
              </li>
            )}
          </TeamTree>
        )}
      </div>
      <div className="actions">
        <button type="button" onClick={() => dialog.current?.close()}>
          취소
        </button>
      </div>
    </dialog>
  )
}
