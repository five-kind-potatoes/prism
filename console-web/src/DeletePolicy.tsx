import { useEffect, useRef } from 'react'
import type { Policy } from './policyExample'
import { insteadOf, removePolicy } from './policyStore'

/** 정책을 삭제하기 전에 한 번 더 묻는다. 사용 중이면 삭제한 뒤에 어떤 정책이 적용되는지 알려 준다 */
export function DeletePolicy({ policy, onClose, onDeleted }: { policy: Policy; onClose: () => void; onDeleted: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const next = insteadOf(policy)
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="delete-title">
      <h2 id="delete-title">"{policy.name}" 정책을 삭제할까요?</h2>
      <p className="muted policy-warn">삭제한 정책은 되돌릴 수 없어요.</p>
      {next && <p className="notice warn policy-warn">사용 중인 정책이에요. 삭제하면 대신 적용되는 정책: {next.name}</p>}
      <div className="actions">
        <button autoFocus onClick={() => dialog.current?.close()}>
          취소
        </button>
        <button
          className="reject"
          onClick={() => {
            removePolicy(policy.id)
            onDeleted()
          }}
        >
          삭제
        </button>
      </div>
    </dialog>
  )
}
