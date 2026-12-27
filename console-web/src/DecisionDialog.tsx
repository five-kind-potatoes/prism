import { type FormEvent, useEffect, useRef, useState } from 'react'
import { ApiError, type BudgetRequest, budgetApi } from './api'
import { won } from './format'
import { Meter, stepOf } from './Meter'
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
  // 마지막 단계에서만 한도가 바뀌므로 그때만 팀 한도를 확인한다
  const isLastStep = r.steps.filter((step) => step.status === 'pending').length === 1
  const isShort = isApproval && isLastStep && r.team_left_krw !== null && Number(amount) > r.team_left_krw
  const willHandOver = isApproval && login.role === 'team_lead' && (isShort || error?.code === 'handover_required')
  const isTooMuch = Number(amount) > highest
  const after = (r.monthly_limit_krw ?? 0) + Number(amount)
  const percent = r.monthly_limit_krw === null ? null : Math.floor((r.used_krw / after) * 100)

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

  const isClosed = error !== null && STALE.includes(error.code)
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="dialog-title">
      <form onSubmit={submit}>
        <h2 id="dialog-title">
          {r.user_name} 증액 {isApproval ? '승인' : '반려'}
        </h2>
        <p className="muted">
          {isApproval ? (r.period === 'this_month' ? '이번 달만 늘리고 다음 달 1일에 원래 한도로 돌아가요.' : '이번 달부터 계속 늘어나요.') : '한도는 그대로 두고 신청을 끝내요.'}
        </p>
        {isApproval && (
          <label>
            승인 금액 (원)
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
            <span id="amount-help" className={`small ${isTooMuch ? 'over' : 'muted'}`}>
              {won(highest)}까지 승인할 수 있어요. 줄여도 돼요.
            </span>
          </label>
        )}
        {isApproval && percent !== null && Number(amount) > 0 && !isTooMuch && (
          <div className="preview">
            <span className="row">
              <span className="muted">바뀐 월 한도 {won(after)}</span>
              <span>{percent}% 사용</span>
            </span>
            <Meter percent={percent} step={stepOf(percent)} label="바뀐 한도 사용률" />
          </div>
        )}
        <label>
          {isApproval ? '의견 (선택)' : '반려 사유'}
          <textarea
            autoFocus={!isApproval}
            required={!isApproval}
            maxLength={500}
            rows={3}
            placeholder={isApproval ? '' : '신청한 직원이 보고 고쳐서 다시 신청할 수 있게 적어 주세요'}
            value={comment}
            onChange={(event) => setComment(event.target.value)}
          />
        </label>
        {isShort && !error && (
          <p className="notice warn">
            {r.team_limit_name}에 남은 한도가 {won(r.team_left_krw)}
            {willHandOver
              ? '이라 직접 승인할 수 없어요. 넘기면 승인 금액은 AX 관리자가 정해요.'
              : '이에요. 금액을 줄이거나 예산 배분에서 조직 한도를 먼저 올려 주세요.'}
          </p>
        )}
        {error && (
          <p role="alert" className={willHandOver ? 'notice warn' : 'notice danger'}>
            {error.message}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={cancel}>
            {isClosed ? '닫기' : '취소'}
          </button>
          <button
            type="submit"
            className={isApproval ? 'primary' : 'primary reject'}
            disabled={isSaving || isClosed || (isApproval ? !Number(amount) || isTooMuch : !comment.trim())}
          >
            {!isApproval ? '반려' : willHandOver ? 'AX 관리자에게 넘기기' : '승인'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
