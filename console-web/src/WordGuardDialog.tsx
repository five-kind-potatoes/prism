import { useEffect, useRef, useState } from 'react'
import { type GuardAction, GUARD_ACTIONS, type WordGuard } from './policyExample'
import { allGuardrails, policiesUsing, saveWordGuard } from './policyStore'

/** 띄어 쓴 단어도 넣을 수 있게 쉼표와 줄바꿈으로만 나눈다. 대소문자만 다른 단어는 하나로 본다 */
function wordsOf(text: string): string[] {
  const words = text.split(/[,\n]/).map((word) => word.trim()).filter(Boolean)
  return words.filter((word, i) => words.findIndex((other) => other.toLowerCase() === word.toLowerCase()) === i)
}

/** 금지어 가드레일을 만들거나 고친다. guard가 없으면 새로 만든다 */
export function WordGuardDialog({ guard, onClose }: { guard?: WordGuard; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState(guard?.name ?? '')
  const [text, setText] = useState(guard?.words.join('\n') ?? '')
  const [action, setAction] = useState<GuardAction>(guard?.action ?? 'block')
  const [error, setError] = useState('')
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const users = guard ? policiesUsing(guard.id).filter(({ isOn }) => isOn) : []

  function save() {
    const words = wordsOf(text)
    const short = words.find((word) => word.length < 2)
    if (!name.trim()) return setError('이름을 입력해 주세요')
    if (allGuardrails().some((other) => other.name === name.trim() && other.id !== guard?.id)) return setError('같은 이름의 가드레일이 있어요')
    if (words.length === 0) return setError('금지어를 하나 이상 입력해 주세요')
    if (short) return setError(`두 글자 이상 입력해 주세요: ${short}`)
    if (!saveWordGuard({ id: guard?.id, name: name.trim(), words, action })) return setError('브라우저에 저장하지 못했어요. 새로고침하면 사라져요')
    dialog.current?.close()
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="word-title">
      <form
        onChange={() => setError('')}
        onSubmit={(event) => {
          event.preventDefault()
          save()
        }}
      >
        <h2 id="word-title">{guard ? '가드레일 수정' : '가드레일 추가'}</h2>
        <label>
          이름
          <input value={name} maxLength={30} placeholder="예: 미공개 프로젝트" onChange={(event) => setName(event.target.value)} />
        </label>
        <label>
          금지어
          <textarea rows={4} value={text} placeholder={'예: 프로젝트 아폴로\n한빛상사'} onChange={(event) => setText(event.target.value)} />
          <span className="small muted">쉼표나 줄바꿈으로 나눠요. 다른 단어 안에 들어 있어도 찾아요.</span>
        </label>
        <label>
          기본 처리
          <select value={action} onChange={(event) => setAction(event.target.value as GuardAction)}>
            {Object.entries(GUARD_ACTIONS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          {guard && <span className="small muted">이미 불러온 정책의 처리는 바뀌지 않아요.</span>}
        </label>
        {users.length > 0 && <p className="notice warn">저장하면 사용 중인 정책에 바로 반영돼요: {users.map((policy) => policy.name).join(', ')}</p>}
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary">
            {guard ? '저장' : '추가'}
          </button>
        </div>
      </form>
    </dialog>
  )
}

/** 삭제하면 불러온 정책에서도 빠지므로, 어느 정책이 쓰는지 알려 주고 묻는다 */
export function DeleteWordGuard({ guard, onClose, onDelete }: { guard: WordGuard; onClose: () => void; onDelete: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const users = policiesUsing(guard.id)
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="word-delete-title">
      <h2 id="word-delete-title">"{guard.name}" 가드레일을 삭제할까요?</h2>
      <p className="muted policy-warn">삭제한 가드레일은 되돌릴 수 없어요.</p>
      {users.length > 0 && <p className="notice warn policy-warn">이 가드레일을 사용하는 정책에서도 빠져요: {users.map((policy) => policy.name).join(', ')}</p>}
      <div className="actions">
        <button autoFocus onClick={() => dialog.current?.close()}>
          취소
        </button>
        <button className="reject" onClick={onDelete}>
          삭제
        </button>
      </div>
    </dialog>
  )
}
