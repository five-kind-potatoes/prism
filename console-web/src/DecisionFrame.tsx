import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { ApiError, type ApprovalRequest } from './api'
import type { Login } from './tempLogin'

const STALE = ['already_closed', 'permission_denied', 'not_found'] // 그사이 다른 사람이 처리했거나 넘겼다

export type DecisionProps<T> = {
  kind: 'approve' | 'reject'
  request: T
  login: Login
  onClose: () => void
  onStale: () => void
  onDone: (result: T) => void
}

/** 신청을 승인하거나 반려하는 창의 틀. 입력 칸은 신청 종류마다 children으로 넣는다. */
export function DecisionFrame<T extends ApprovalRequest>(props: {
  decision: DecisionProps<T>
  title: string
  note?: string
  commentLabel: string
  submitLabel: string
  isBlocked: boolean
  error: ApiError | null
  setError: (error: ApiError | null) => void
  save: (comment: string) => Promise<T>
  /** 오류가 아니라 다음에 할 일을 알리는 말이면 의견 칸 위에 노란색으로 보인다 */
  isErrorGuide?: boolean
  children?: ReactNode
}) {
  const { decision, title, note, commentLabel, submitLabel, isBlocked, error, setError, save, isErrorGuide, children } = props
  const { kind, request: r, onClose, onStale, onDone } = decision
  const isApproval = kind === 'approve'
  const dialog = useRef<HTMLDialogElement>(null)
  const [comment, setComment] = useState('')
  const [isSaving, setIsSaving] = useState(false)

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  function cancel() {
    dialog.current?.close() // 창을 열었던 버튼으로 초점이 돌아간다
    onClose()
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setIsSaving(true)
    try {
      onDone(await save(comment))
    } catch (reason) {
      const failed = reason instanceof ApiError ? reason : new ApiError('unknown', '저장하지 못했습니다.')
      setError(failed)
      setIsSaving(false)
      if (STALE.includes(failed.code)) onStale()
    }
  }

  const message = error && (
    <p role="alert" className={isErrorGuide ? 'notice warn' : 'notice danger'}>
      {error.message}
    </p>
  )
  if (error && STALE.includes(error.code)) {
    return (
      <dialog ref={dialog} onClose={onClose} aria-labelledby="dialog-title">
        <form onSubmit={(event) => event.preventDefault()}>
          <h2 id="dialog-title">{r.user_name} 신청</h2>
          {message}
          <button type="button" autoFocus onClick={cancel}>
            결과 보기
          </button>
        </form>
      </dialog>
    )
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="dialog-title">
      <form onSubmit={submit}>
        <h2 id="dialog-title">
          {r.user_name} {title}
        </h2>
        {note && <p className="muted">{note}</p>}
        {children}
        {isErrorGuide && message}
        <label>
          {commentLabel}
          <textarea
            autoFocus={!isApproval}
            required={!isApproval}
            maxLength={500}
            rows={3}
            placeholder={isApproval ? '' : '직원이 보고 고쳐서 다시 신청할 수 있게 적어 주세요'}
            value={comment}
            onChange={(event) => setComment(event.target.value)}
          />
        </label>
        {!isErrorGuide && message}
        <div className="actions">
          <button type="button" onClick={cancel}>
            취소
          </button>
          <button type="submit" className={isApproval ? 'primary' : 'primary reject'} disabled={isSaving || isBlocked || (!isApproval && !comment.trim())}>
            {submitLabel}
          </button>
        </div>
      </form>
    </dialog>
  )
}
