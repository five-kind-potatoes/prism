import { type FormEvent, useEffect, useRef, useState } from 'react'
import { consoleApi, type ReceivedException, type SecurityException } from './consoleApi'
import { ExceptionDetail } from './ExceptionDetail'
import { today } from './format'
import { useSend } from './KeyPage'
import { itemNames, PeriodFields } from './SecurityExceptionPage'

/** 결재자가 보는 보안 예외 한 건. onDone을 주면 승인하거나 반려할 수 있다 */
export function ReceivedCard({ request: r, onDone }: { request: ReceivedException; onDone?: () => void }) {
  return (
    <>
      <ExceptionDetail request={r} drafter={r.name} place={r.team ?? undefined} />
      {onDone && <Decision request={r} isAdmin={false} onDone={onDone} />}
    </>
  )
}

/** 지금 결재하는 사람 다음에 처리할 사람 */
export function nextOf({ steps }: SecurityException): string {
  const next = steps.slice(steps.findIndex(({ status }) => status === 'pending') + 1).find(({ status }) => status === 'waiting')
  return next ? `${next.kind} ${next.name}` : '보안 관리자 승인'
}

/** 승인과 반려 버튼. 결재자와, 결재가 끝난 신청을 허용하는 보안 관리자(isAdmin)가 함께 쓴다 */
export function Decision({ request: r, isAdmin, onDone }: { request: SecurityException; isAdmin: boolean; onDone: () => void }) {
  const [isApproval, setIsApproval] = useState<boolean | null>(null)
  const problem = !r.is_requestable ? '예외 불가 검사 대상 포함 · 반려만 가능' : r.is_expired ? '신청 기간 만료 · 반려만 가능' : ''
  return (
    <>
      {problem && <p className="notice warn">{problem}</p>}
      <div className="paper-actions">
        <button onClick={() => setIsApproval(false)}>반려</button>
        <button className="primary" disabled={problem !== ''} onClick={() => setIsApproval(true)}>
          승인
        </button>
      </div>
      {isApproval !== null && (
        <DecisionDialog
          request={r}
          isAdmin={isAdmin}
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

function DecisionDialog({ request: r, isAdmin, isApproval, onClose }: { request: SecurityException; isAdmin: boolean; isApproval: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  // 시작일이 지났으면 오늘부터 허용한다
  const limit = { start: r.start_on < today() ? today() : r.start_on, end: r.end_on }
  const [period, setPeriod] = useState(limit)
  const [comment, setComment] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      if (isAdmin) await (isApproval ? consoleApi.approveSecurityException(r.id, period) : consoleApi.rejectSecurityException(r.id, comment.trim()))
      else await (isApproval ? consoleApi.approveReceivedException(r.id) : consoleApi.rejectReceivedException(r.id, comment.trim()))
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="received-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="received-title">
          {r.name} 보안 예외 {isApproval ? '승인' : '반려'}
        </h2>
        <p className="muted">{itemNames(r)}</p>
        {isApproval && isAdmin && <PeriodFields period={period} limit={limit} onChange={setPeriod} />}
        {isApproval && !isAdmin && <p>다음 차례: {nextOf(r)}</p>}
        {!isApproval && (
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
          <button type="submit" className={isApproval ? 'primary' : 'primary reject'} disabled={isSending || (!isApproval && !comment.trim())}>
            {isApproval ? '승인' : '반려'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
