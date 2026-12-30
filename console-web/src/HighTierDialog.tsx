import { useState } from 'react'
import { type ApiError, type HighTierRequest, highTierApi } from './api'
import { type DecisionProps, DecisionFrame } from './DecisionFrame'
import { addDays, dayLabel, today } from './format'

/** 고성능 업무 신청을 승인하거나 반려하는 창 */
export function HighTierDialog(props: DecisionProps<HighTierRequest>) {
  const { kind, request: r, login } = props
  const isApproval = kind === 'approve'
  const first = r.previous_ends_on ? addDays(r.previous_ends_on, 1) : today() // 연장이면 지금 끝나는 날보다 뒤여야 한다
  const last = addDays(today(), 365)
  const isAllowed = (day: string) => first <= day && day <= last
  const [endsOn, setEndsOn] = useState(isAllowed(r.requested_ends_on) ? r.requested_ends_on : '')
  const [error, setError] = useState<ApiError | null>(null)
  const api = highTierApi(login.id)

  return (
    <DecisionFrame
      decision={props}
      title={isApproval ? '신청 승인' : '신청 반려'}
      note={
        isApproval
          ? `정한 날까지 "${r.work_name}" 질문에 고성능 모델이 답하고, 다음 날부터 원래 모델로 돌아가요. 월 한도는 늘지 않아요.`
          : r.previous_ends_on
            ? `기간을 늘리지 않아요. 고성능 모델은 ${dayLabel(r.previous_ends_on)}까지만 답해요.`
            : '지금 쓰는 모델을 그대로 두고 신청을 끝내요.'
      }
      commentLabel={isApproval ? '의견 (선택)' : '반려 사유 (필수)'}
      submitLabel={isApproval ? '승인' : '반려'}
      isBlocked={isApproval && !isAllowed(endsOn)}
      error={error}
      setError={setError}
      save={(comment) => (isApproval ? api.approve(r.request_id, endsOn, comment) : api.reject(r.request_id, comment))}
    >
      {isApproval && (
        <label>
          끝나는 날
          <input
            type="date"
            autoFocus
            required
            min={first}
            max={last}
            aria-describedby="day-help"
            aria-invalid={!isAllowed(endsOn)}
            value={endsOn}
            onChange={(event) => {
              setEndsOn(event.target.value)
              setError(null)
            }}
          />
          <span id="day-help" className={`small ${isAllowed(endsOn) ? 'muted' : 'over'}`}>
            {isAllowed(endsOn) ? `직원은 ${dayLabel(r.requested_ends_on)}까지 신청했어요.` : `${dayLabel(first)}부터 ${dayLabel(last)} 사이에서 골라 주세요.`}
          </span>
        </label>
      )}
    </DecisionFrame>
  )
}
