import { useEffect, useRef, useState } from 'react'
import type { ExceptionRail } from './consoleApi'

type Item = { id: number; name: string }

/** 보안 예외를 신청할 검사 대상을 고르는 팝업. 하나씩 고르거나, 가드레일을 골라 그 안의 대상을 한꺼번에 넣는다 */
export function ExceptionItemPicker(props: { items: Item[]; rails: ExceptionRail[]; picked: number[]; onPick: (items: number[]) => void; onClose: () => void }) {
  const { items, rails, onPick, onClose } = props
  const dialog = useRef<HTMLDialogElement>(null)
  const [byRail, setByRail] = useState(false)
  const [picked, setPicked] = useState(props.picked)
  const [text, setText] = useState('')
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const has = (name: string) => name.toLowerCase().includes(text.trim().toLowerCase())
  const set = (ids: number[], isOn: boolean) => setPicked([...picked.filter((id) => !ids.includes(id)), ...(isOn ? ids : [])])
  const nameOf = (id: number) => items.find((item) => item.id === id)?.name ?? ''
  const shownItems = items.filter(({ name }) => has(name))
  const shownRails = rails.filter(({ name }) => has(name))
  return (
    <dialog ref={dialog} className="exception-picker" onClose={onClose} aria-labelledby="exception-picker-title">
      <h2 id="exception-picker-title">검사 대상 추가</h2>
      <div className="tabs" role="group" aria-label="고르는 방법">
        <button type="button" aria-pressed={!byRail} onClick={() => (setByRail(false), setText(''))}>
          검사 대상
        </button>
        <button type="button" aria-pressed={byRail} onClick={() => (setByRail(true), setText(''))}>
          가드레일
        </button>
      </div>
      <input type="search" autoComplete="off" aria-label="이름으로 찾기" placeholder="이름으로 찾기" value={text} onChange={(event) => setText(event.target.value)} />
      <div className="exception-choices">
        {(byRail ? shownRails : shownItems).length === 0 && <p className="muted">찾은 결과 없음</p>}
        {!byRail &&
          shownItems.map(({ id, name }) => (
            <label key={id} className="check">
              <input type="checkbox" checked={picked.includes(id)} onChange={(event) => set([id], event.target.checked)} />
              {name}
            </label>
          ))}
        {byRail &&
          shownRails.map((rail) => {
            const count = rail.item_ids.filter((id) => picked.includes(id)).length
            const isEmpty = rail.item_ids.length === 0
            const isAll = !isEmpty && count === rail.item_ids.length
            return (
              <label key={rail.id} className="check">
                <input
                  type="checkbox"
                  ref={(box) => {
                    if (box) box.indeterminate = count > 0 && !isAll // 일부만 골랐다는 표시
                  }}
                  checked={isAll}
                  disabled={isEmpty}
                  onChange={() => set(rail.item_ids, !isAll)}
                />
                <span className={isEmpty ? 'muted' : undefined}>
                  {rail.name}
                  {!isEmpty && <span className="small muted">신청 가능: {rail.item_ids.map(nameOf).join(', ')}</span>}
                  {rail.refused.length > 0 && <span className="small muted">신청 불가: {rail.refused.join(', ')}</span>}
                </span>
              </label>
            )
          })}
      </div>
      <div className="actions">
        <button type="button" onClick={() => dialog.current?.close()}>
          취소
        </button>
        <button
          type="button"
          className="primary"
          onClick={() => {
            onPick(picked)
            dialog.current?.close()
          }}
        >
          {picked.length > 0 ? `${picked.length}개 적용` : '적용'}
        </button>
      </div>
    </dialog>
  )
}
