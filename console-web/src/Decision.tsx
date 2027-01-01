import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { useSend } from './KeyPage'

type Props = {
  /** 예: 이서연 보안 예외 */
  name: string
  about: string
  /** 승인할 때 더 보이는 것. 다음 차례나 고칠 수 있는 칸 */
  children: ReactNode
  /** children의 칸을 잘못 채웠으면 승인할 수 없다 */
  isInvalid?: boolean
  approve: () => Promise<unknown>
  reject: (comment: string) => Promise<unknown>
}

/** 승인과 반려 버튼. 결재자와 마지막 담당자가 함께 쓴다. problem을 주면 그 까닭을 보이고 반려만 할 수 있다 */
export function Decision({ problem, onDone, ...props }: Props & { problem?: string; onDone: () => void }) {
  const [isApproval, setIsApproval] = useState<boolean | null>(null)
  return (
    <>
      {problem && <p className="notice warn">{problem} · 반려만 가능</p>}
      <div className="paper-actions">
        <button onClick={() => setIsApproval(false)}>반려</button>
        <button className="primary" disabled={!!problem} onClick={() => setIsApproval(true)}>
          승인
        </button>
      </div>
      {isApproval !== null && (
        <DecisionDialog
          {...props}
          isApproval={isApproval}
          onClose={() => {
            setIsApproval(null)
            onDone() // 그만둔 까닭이 그사이 취소돼서일 수 있다
          }}
        />
      )}
    </>
  )
}

function DecisionDialog({ name, about, children, isInvalid, approve, reject, isApproval, onClose }: Props & { isApproval: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [comment, setComment] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      await (isApproval ? approve() : reject(comment.trim()))
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="received-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="received-title">
          {name} {isApproval ? '승인' : '반려'}
        </h2>
        <p className="muted">{about}</p>
        {isApproval ? (
          children
        ) : (
          <label>
            반려 사유
            <textarea autoFocus required maxLength={500} rows={3} value={comment} onChange={(event) => setComment(event.target.value)} />
          </label>
        )}
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className={isApproval ? 'primary' : 'primary reject'} disabled={isSending || (isApproval ? isInvalid : !comment.trim())}>
            {isApproval ? '승인' : '반려'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
