import { Plus } from 'lucide-react'
import { useRef, useState } from 'react'

/** 목록에 있는 항목을 골라 정책에 불러오는 버튼과 창. items는 아직 불러오지 않은 항목이다 */
export function LoadButton({ title, items, onLoad }: { title: string; items: { id: string; name: string; note: string }[]; onLoad: (ids: string[]) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [picked, setPicked] = useState<string[]>([])
  return (
    <>
      <button
        type="button"
        className="policy-load"
        onClick={() => {
          setPicked([])
          dialog.current?.showModal()
        }}
      >
        <Plus size={16} aria-hidden /> {title}
      </button>
      <dialog ref={dialog} aria-labelledby="load-title">
        <h2 id="load-title">{title}</h2>
        <div className="policy-if policy-pick">
          {items.map(({ id, name, note }) => (
            <label key={id}>
              <input
                type="checkbox"
                checked={picked.includes(id)}
                onChange={(event) => setPicked(event.target.checked ? [...picked, id] : picked.filter((other) => other !== id))}
              />
              <span>
                {name}
                <span className="small muted policy-note">{note}</span>
              </span>
            </label>
          ))}
        </div>
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button
            type="button"
            className="primary"
            disabled={picked.length === 0}
            onClick={() => {
              dialog.current?.close()
              onLoad(picked)
            }}
          >
            {picked.length > 0 ? `${picked.length}개 불러오기` : '불러오기'}
          </button>
        </div>
      </dialog>
    </>
  )
}
