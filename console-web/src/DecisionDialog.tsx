import { useState } from 'react'
import { type ApiError, type BudgetRequest, budgetApi } from './api'
import { type DecisionProps, DecisionFrame } from './DecisionFrame'
import { dayLabel, monthEnd, won } from './format'

/** 증액 신청을 승인하거나 반려하는 창 */
export function DecisionDialog(props: DecisionProps<BudgetRequest>) {
  const { kind, request: r, login } = props
  const isApproval = kind === 'approve'
  const highest = r.approved_amount_krw ?? r.requested_amount_krw // 앞 단계에서 줄였으면 그 금액까지만 된다
  const [amount, setAmount] = useState(String(highest))
  const [error, setError] = useState<ApiError | null>(null)
  // 마지막 단계에서만 한도가 바뀌므로 그때만 팀 한도를 확인한다
  const isLastStep = r.steps.filter((step) => step.status === 'pending').length === 1
  const isTooMuch = Number(amount) > highest
  const isShort = isApproval && isLastStep && !isTooMuch && r.max_increase_krw !== null && Number(amount) > r.max_increase_krw
  const willHandOver = isApproval && login.role === 'team_lead' && (isShort || error?.code === 'handover_required')
  const approvalNote = r.period === 'this_month' ? `${dayLabel(monthEnd())}까지만 늘고, 다음 날 원래 한도로 돌아가요.` : '이번 달부터 계속 늘어나요.'
  const api = budgetApi(login.id)

  return (
    <DecisionFrame
      decision={props}
      title={!isApproval ? '신청 반려' : willHandOver ? '신청 넘기기' : '신청 승인'}
      note={!isApproval ? '한도는 그대로 두고 신청을 끝내요.' : willHandOver ? undefined : approvalNote}
      commentLabel={!isApproval ? '반려 사유 (필수)' : willHandOver ? '전할 말 (선택)' : '의견 (선택)'}
      submitLabel={!isApproval ? '반려' : willHandOver ? '넘기기' : '승인'}
      isBlocked={isApproval && (!Number(amount) || isTooMuch || (isShort && !willHandOver))}
      error={error}
      setError={setError}
      isErrorGuide={willHandOver}
      save={(comment) => (isApproval ? api.approve(r.request_id, Number(amount), comment, willHandOver) : api.reject(r.request_id, comment))}
    >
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
    </DecisionFrame>
  )
}
