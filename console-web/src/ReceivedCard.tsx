import { type FormEvent, useEffect, useRef, useState } from 'react'
import { PathProgress } from './approvalPath'
import { consoleApi, type ReceivedException } from './consoleApi'
import { today } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { itemNames, PeriodFields, periodLabel } from './SecurityExceptionPage'

/** 내 페이지의 받은 결재. 결재경로에 들어간 직원이면 콘솔 역할이 없어도 여기서 처리한다. 받은 것이 없으면 보이지 않는다 */
export function ReceivedCard() {
  const loaded = useLoad(consoleApi.receivedExceptions)
  const [decision, setDecision] = useState<{ request: ReceivedException; isApproval: boolean } | null>(null)
  const { data } = loaded
  if (data?.length === 0) return null
  const waiting = data?.filter((r) => r.is_my_turn) ?? []
  const done = data?.filter((r) => !r.is_my_turn) ?? []
  return (
    <section className="card" id="received">
      <div className="card-head">
        <h2>
          받은 결재 {waiting.length > 0 && <span className="count">{waiting.length}</span>}
        </h2>
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && waiting.length === 0 && <p className="muted">처리할 결재 없음</p>}
      {waiting.map((r) => (
        <Request key={r.id} request={r} onDecide={(isApproval) => setDecision({ request: r, isApproval })} />
      ))}
      {done.length > 0 && (
        <details>
          <summary>처리한 결재 {done.length}건</summary>
          <div className="received-done">
            {done.map((r) => (
              <Request key={r.id} request={r} />
            ))}
          </div>
        </details>
      )}
      {decision && (
        <DecisionDialog
          {...decision}
          onClose={() => {
            setDecision(null)
            loaded.retry() // 그만둔 까닭이 그사이 취소돼서일 수 있다
          }}
        />
      )}
    </section>
  )
}

function Request({ request: r, onDecide }: { request: ReceivedException; onDecide?: (isApproval: boolean) => void }) {
  const problem = !r.is_requestable ? '삭제되었거나 예외를 줄 수 없는 검사 대상 포함. 반려만 가능' : r.is_expired ? '신청 기간 지남. 반려만 가능' : ''
  return (
    <div className="my-request">
      <div>
        <h3>
          {r.name} <span className="muted small">{r.team}</span>
        </h3>
        <p>
          보안 예외 · {itemNames(r)}
          <br />
          {r.since ? `허용 ${periodLabel(r.since, r.through!)}` : `신청 ${periodLabel(r.start_on, r.end_on)}`}
        </p>
        <blockquote>{r.reason}</blockquote>
        <PathProgress drafter={r.name} request={r} />
        {r.comment && <p>반려 사유: {r.comment}</p>}
        {onDecide && problem && <p className="notice warn">{problem}</p>}
        {onDecide && (
          <div className="actions">
            <button onClick={() => onDecide(false)}>반려</button>
            <button className="primary" disabled={problem !== ''} onClick={() => onDecide(true)}>
              승인
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

function DecisionDialog({ request: r, isApproval, onClose }: { request: ReceivedException; isApproval: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  // 시작일이 지났으면 오늘부터 허용한다
  const limit = { start: r.start_on < today() ? today() : r.start_on, end: r.end_on }
  const [period, setPeriod] = useState(limit)
  const [comment, setComment] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const next = r.steps.slice(r.steps.findIndex(({ status }) => status === 'pending') + 1).find(({ status }) => status === 'waiting')
  function save(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      if (!isApproval) await consoleApi.rejectReceivedException(r.id, comment.trim())
      else await consoleApi.approveReceivedException(r.id, r.is_final ? period : null)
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
        {isApproval && r.is_final && <PeriodFields period={period} limit={limit} onChange={setPeriod} />}
        {isApproval && !r.is_final && (
          <p>
            승인 후 {next?.kind} {next?.name}에게 전달
          </p>
        )}
        {!isApproval && (
          <label>
            반려 사유
            <textarea autoFocus required maxLength={500} rows={3} placeholder="신청한 직원에게 표시" value={comment} onChange={(event) => setComment(event.target.value)} />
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
