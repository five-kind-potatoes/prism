import { type FormEvent, useEffect, useRef, useState } from 'react'
import { ApiError, type BudgetRequest, budgetApi } from './api'
import { dayLabel, monthEnd, won } from './format'
import type { Login } from './tempLogin'

const STALE = ['already_closed', 'permission_denied', 'not_found'] // 그사이 다른 사람이 처리했거나 넘겼다

/** 증액 신청을 승인하거나 반려하는 창 */
export function DecisionDialog(props: {
  kind: 'approve' | 'reject'
  request: BudgetRequest
  login: Login
  onClose: () => void
  onStale: () => void
  onDone: (result: BudgetRequest) => void
}) {
  const { kind, request: r, login, onClose, onStale, onDone } = props
  const isApproval = kind === 'approve'
  const highest = r.approved_amount_krw ?? r.requested_amount_krw // 앞 단계에서 줄였으면 그 금액까지만 된다
  const dialog = useRef<HTMLDialogElement>(null)
  const [amount, setAmount] = useState(String(highest))
  const [comment, setComment] = useState('')
  const [error, setError] = useState<ApiError | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const isClosed = error !== null && STALE.includes(error.code)
  // 마지막 단계에서만 한도가 바뀌므로 그때만 팀 한도를 확인한다
  const isLastStep = r.steps.filter((step) => step.status === 'pending').length === 1
  const isTooMuch = Number(amount) > highest
  const isShort = isApproval && isLastStep && !isTooMuch && r.max_increase_krw !== null && Number(amount) > r.max_increase_krw
  const willHandOver = isApproval && login.role === 'team_lead' && (isShort || error?.code === 'handover_required')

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
    const api = budgetApi(login.id)
    try {
      onDone(isApproval ? await api.approve(r.request_id, Number(amount), comment, willHandOver) : await api.reject(r.request_id, comment))
    } catch (reason) {
      const failed = reason instanceof ApiError ? reason : new ApiError('unknown', '저장하지 못했습니다.')
      setError(failed)
      setIsSaving(false)
      if (STALE.includes(failed.code)) onStale()
    }
  }

  const message = error && (
    <p role="alert" className={willHandOver ? 'notice warn' : 'notice danger'}>
      {error.message}
    </p>
  )
  if (isClosed) {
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
          {r.user_name} {!isApproval ? '신청 반려' : willHandOver ? '신청 넘기기' : '신청 승인'}
        </h2>
        {!willHandOver && (
          <p className="muted">
            {!isApproval
              ? '한도는 그대로 두고 신청을 끝내요.'
              : r.period === 'this_month'
                ? `${dayLabel(monthEnd())}까지만 늘고, 다음 날 원래 한도로 돌아가요.`
                : '이번 달부터 계속 늘어나요.'}
          </p>
        )}
        {isApproval && !(willHandOver && r.max_increase_krw === 0) && (
          <label>
            {willHandOver ? '금액 (원)' : '승인할 금액 (원)'}
            <input
              autoFocus
              required
              inputMode="numeric"
              aria-describedby="amount-help"
              aria-invalid={isTooMuch}
              value={amount && Number(amount).toLocaleString('ko-KR')}
              onChange={(event) => {
                setAmount(event.target.value.replace(/\D/g, '').slice(0, 10))
                setError(null) // 금액을 바꾸면 처음부터 다시 확인한다
              }}
            />
            {!isShort && (
              <span id="amount-help" className={`small ${isTooMuch || !Number(amount) ? 'over' : 'muted'}`}>
                {isTooMuch
                  ? `${won(highest)}보다 많이 승인할 수 없어요.`
                  : !Number(amount)
                    ? '승인할 금액을 입력해 주세요.'
                    : r.monthly_limit_krw === null || willHandOver
                      ? ''
                      : `월 한도가 ${won(r.monthly_limit_krw)}에서 ${won(r.monthly_limit_krw + Number(amount))}으로 늘어나요.`}
              </span>
            )}
          </label>
        )}
        {isShort && (
          <p id="amount-help" className="notice warn">
            {`팀 한도가 모자라서 ${r.max_increase_krw! > 0 ? `${won(r.max_increase_krw)}까지만` : '지금은'} 승인할 수 ${r.max_increase_krw! > 0 ? '있' : '없'}어요.`}
            {willHandOver ? ` 넘기면 신청 금액 ${won(highest)} 그대로 전해지고, 승인할 금액은 AX 관리자가 정해요.` : ' 더 필요하면 예산 배분에서 조직 한도를 먼저 올려 주세요.'}
          </p>
        )}
        {willHandOver && message}
        <label>
          {!isApproval ? '반려 사유 (필수)' : willHandOver ? '전할 말 (선택)' : '의견 (선택)'}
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
        {!willHandOver && message}
        <div className="actions">
          <button type="button" onClick={cancel}>
            취소
          </button>
          <button
            type="submit"
            className={isApproval ? 'primary' : 'primary reject'}
            disabled={isSaving || (isApproval ? !Number(amount) || isTooMuch || (isShort && !willHandOver) : !comment.trim())}
          >
            {!isApproval ? '반려' : willHandOver ? '넘기기' : '승인'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
