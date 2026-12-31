import { useState } from 'react'
import { DecisionDialog } from './BudgetRequestPage'
import { type BudgetRequest, consoleApi, type EmployeeUsage, type MyBudgetRequest } from './consoleApi'
import { dollars, timeLabel } from './format'
import { useSend } from './KeyPage'
import { LimitChange } from './LimitChange'

// 전자결재에 보이는 예산 신청. 신청과 승인은 예산 > 예산 신청 화면과 같은 API를 쓴다

/** 내가 낸 예산 신청 한 건 */
export function MyBudgetCard({ request: r, onChange }: { request: MyBudgetRequest; onChange: () => void }) {
  const { isSending, error, send } = useSend()
  const state = { pending: '승인 대기', approved: '승인', rejected: '반려', canceled: '취소' }[r.status]
  return (
    <div className="my-request">
      <div>
        <h3>
          <span className="tag">예산</span> 월 한도 +{dollars(r.approved_usd ?? r.amount_usd)} · {state}
        </h3>
        <p className="muted small">
          {timeLabel(r.created_at)} 신청{r.closed_at && ` · ${r.decided_by} ${timeLabel(r.closed_at)}`}
        </p>
        <p>{r.reason}</p>
        {r.status === 'pending' && <p className="muted small">결재자: 팀장 또는 예산 담당자</p>}
        {r.comment && <p>반려 사유: {r.comment}</p>}
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
      </div>
      {r.status === 'pending' && (
        // 그사이 처리됐어도 새 상태를 보여 준다
        <button disabled={isSending} onClick={() => void send(() => consoleApi.cancelBudgetRequest(r.id).finally(onChange))}>
          신청 취소
        </button>
      )}
    </div>
  )
}

/** 결재자가 보는 예산 신청 한 건. onDone을 주면 승인하거나 반려할 수 있다 */
export function BudgetApprovalCard({ request: r, person, onDone }: { request: BudgetRequest; person?: EmployeeUsage; onDone?: () => void }) {
  const [kind, setKind] = useState<'approve' | 'reject' | null>(null)
  const limit = person?.limit_usd ?? null
  return (
    <>
      <div className="my-request">
        <div>
          <h3>
            <span className="tag">예산</span> {r.name} <span className="muted small">{r.team}</span>
          </h3>
          <p>월 한도 +{dollars(r.approved_usd ?? r.amount_usd)}</p>
          <p className="muted small">
            {timeLabel(r.created_at)} 신청{r.closed_at && ` · ${timeLabel(r.closed_at)} ${r.status === 'approved' ? '승인' : '반려'}`}
          </p>
          <blockquote>{r.reason}</blockquote>
          {r.comment && <p>반려 사유: {r.comment}</p>}
          {onDone && (
            <>
              {limit === null ? (
                <p className="notice warn">정해진 한도가 없거나 팀을 옮긴 직원. 반려만 가능</p>
              ) : (
                <LimitChange used={Number(person!.used_usd)} limit={Number(limit)} after={Number(limit) + Number(r.amount_usd)} />
              )}
              <div className="actions">
                <button onClick={() => setKind('reject')}>반려</button>
                <button className="primary" disabled={limit === null} onClick={() => setKind('approve')}>
                  승인
                </button>
              </div>
            </>
          )}
        </div>
      </div>
      {onDone && kind && (
        <DecisionDialog
          kind={kind}
          request={r}
          person={person}
          onClose={() => {
            setKind(null)
            onDone() // 그만둔 까닭이 다른 사람이 먼저 처리해서일 수 있다
          }}
        />
      )}
    </>
  )
}
