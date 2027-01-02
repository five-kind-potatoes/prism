import { Plus } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { isSolo, nextOf, PathDialog, PathProgress, type PathStep, PathSummary, pathBody, pathProblem, pendingStep, stepOf } from './approvalPath'
import type { Org } from './budgetMath'
import { type Approver, type BudgetRequest, consoleApi, type EmployeeUsage, type MyBudgetRequest, type MyUsage, type ReceivedBudget } from './consoleApi'
import { Decision } from './Decision'
import { dollars } from './format'
import { useSend } from './KeyPage'
import { LimitChange } from './LimitChange'
import { PaperFacts } from './PaperFacts'

/** 표의 내용 칸에 보이는 금액 */
export const budgetAmount = (r: MyBudgetRequest) => `+${dollars(r.approved_usd ?? r.amount_usd)}`

export function budgetState(r: MyBudgetRequest): string {
  if (r.state === 'pending') return `${pendingStep(r.steps)?.kind ?? '결재'} 대기`
  return { review: '담당자 승인 대기', approved: '승인', rejected: '반려', canceled: '취소' }[r.state]
}
export const isAmount = (text: string) => /^\d{1,7}(\.\d{1,2})?$/.test(text) && Number(text) > 0

/** 한도가 없던 직원이 승인받자마자 막히는지. 한도가 있던 직원은 이미 막혀 있던 것이라 알리지 않는다 */
export const stopsNow = (limit: string | null, used: string, amount: string) => limit === null && Number(amount) <= Number(used)

/** 승인하면 월 한도가 어떻게 되는지 */
function LimitPreview({ limit, used, amount }: { limit: string | null; used: string; amount: string }) {
  if (limit !== null) return <LimitChange used={Number(used)} limit={Number(limit)} after={Number(limit) + Number(amount)} />
  return (
    <p className={`notice ${stopsNow(limit, used, amount) ? 'danger' : 'info'}`}>
      현재 한도 없음 → 월 한도 {dollars(amount)} · 이번 달 사용 {dollars(used)}
      {stopsNow(limit, used, amount) && ' · 승인 즉시 사용 중단'}
    </p>
  )
}

/** 예산 신청서의 결재칸과 내용. 신청한 사람, 결재하는 사람, 예산 담당자가 같은 것을 본다 */
function BudgetDetail({ request: r, drafter, place }: { request: MyBudgetRequest; drafter: string; place?: string }) {
  return (
    <>
      <PathProgress drafter={drafter} request={r} admin="예산 담당자" />
      <PaperFacts
        facts={[
          ['신청자', place && `${drafter} (${place})`],
          ['신청 금액', dollars(r.amount_usd)],
          ['승인 금액', r.approved_usd && dollars(r.approved_usd)],
          ['승인 후 한도', r.limit_usd && dollars(r.limit_usd)],
          ['사유', r.reason],
          ['반려 사유', r.comment],
        ]}
      />
    </>
  )
}

/** 전자결재의 내 신청에 보이는 예산 신청 한 건 */
export function MyBudgetCard({ request: r, myName, usage, onChange }: { request: MyBudgetRequest; myName: string; usage: MyUsage | null; onChange: () => void }) {
  const { isSending, error, send } = useSend()
  return (
    <>
      <BudgetDetail request={r} drafter={myName} />
      {r.status === 'pending' && usage && <LimitPreview limit={usage.limit_usd} used={usage.used_usd} amount={r.amount_usd} />}
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {r.status === 'pending' && (
        <div className="paper-actions">
          {/* 그사이 처리됐어도 새 상태를 보여 준다 */}
          <button disabled={isSending} onClick={() => void send(() => consoleApi.cancelBudgetRequest(r.id).finally(onChange))}>
            신청 취소
          </button>
        </div>
      )}
    </>
  )
}

/** 결재자가 보는 예산 신청 한 건. onDone을 주면 승인하거나 반려할 수 있다 */
export function ReceivedBudgetCard({ request: r, onDone }: { request: ReceivedBudget; onDone?: () => void }) {
  return (
    <>
      <BudgetDetail request={r} drafter={r.name} place={r.team} />
      {onDone && (
        <>
          {r.used_usd !== null && <LimitPreview limit={r.now_limit_usd} used={r.used_usd} amount={r.amount_usd} />}
          <Decision
            name={`${r.name} 예산 신청`}
            about={budgetAmount(r)}
            problem={r.used_usd === null ? '소속 팀 직원 아님' : ''}
            approve={() => consoleApi.approveReceivedBudget(r.id)}
            reject={(comment) => consoleApi.rejectReceivedBudget(r.id, comment)}
            onDone={onDone}
          >
            <p>다음 차례: {nextOf(r, '예산 담당자')}</p>
          </Decision>
        </>
      )}
    </>
  )
}

/** 예산 담당자가 보는 예산 신청 한 건. 결재가 끝났고 그 팀의 예산을 바꿀 수 있으면 onDone을 주어 처리하게 한다 */
export function BudgetReviewCard({ request: r, person, org, onDone }: { request: BudgetRequest; person?: EmployeeUsage; org?: Org; onDone?: () => void }) {
  const [amount, setAmount] = useState(String(Number(r.amount_usd)))
  const isValid = isAmount(amount) && Number(amount) <= Number(r.amount_usd) // 신청한 금액보다 줄일 수만 있다
  const limit = person?.limit_usd ?? null
  const left = org?.ownLeft ?? null
  return (
    <>
      <BudgetDetail request={r} drafter={r.name} place={`${r.team} · ${r.employee_no}`} />
      {r.status === 'pending' && person && <LimitPreview limit={limit} used={person.used_usd} amount={r.amount_usd} />}
      {r.status === 'pending' && org && (
        <p className={left && left.usd < Number(r.amount_usd) ? 'notice warn' : 'small muted team-left'}>팀 잔여 예산 {left ? `${dollars(Math.max(left.usd, 0))} (${left.by})` : '제한 없음'}</p>
      )}
      {onDone && (
        <Decision
          name={`${r.name} 예산 신청`}
          about={`신청 금액 ${dollars(r.amount_usd)}`}
          problem={person ? '' : '소속 팀 직원 아님'}
          isInvalid={!isValid}
          approve={() => consoleApi.approveBudgetRequest(r, amount, limit)}
          reject={(comment) => consoleApi.rejectBudgetRequest(r, comment)}
          onDone={onDone}
        >
          <label>
            승인 금액 (달러)
            <input autoFocus required inputMode="decimal" aria-invalid={!isValid} aria-describedby="decision-help" value={amount} onChange={(event) => setAmount(event.target.value.trim())} />
            <span id="decision-help" className={`small ${isValid ? 'muted' : 'over'}`}>
              {isValid ? `월 한도 ${limit === null ? '없음' : dollars(limit)} → ${dollars(Number(limit) + Number(amount))}` : `0 초과 ${dollars(r.amount_usd)} 이하`}
            </span>
          </label>
          {person && stopsNow(limit, person.used_usd, amount) && <p className="notice danger">이번 달 사용 {dollars(person.used_usd)} · 승인 즉시 사용 중단</p>}
        </Decision>
      )}
    </>
  )
}

/** 본인의 월 한도를 올려 달라고, 직접 정한 결재자에게 신청하는 창 */
export function BudgetDialog({ usage, me, suggested, hasPath, onClose }: { usage: MyUsage; me: Approver; suggested: Approver | null; /** 전사 정책에서 결재경로를 거치게 했는지 */ hasPath: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [title, setTitle] = useState('')
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [path, setPath] = useState<PathStep[]>(suggested ? [stepOf(suggested, '결재')] : [])
  const [isRouting, setIsRouting] = useState(false)
  const [isConfirming, setIsConfirming] = useState(false) // 1인 결재인지 한 번 더 묻는 중
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const { limit_usd: limit, used_usd: used } = usage
  const isValid = isAmount(amount)
  const now = limit === null ? '없음' : dollars(limit)
  function save(event: FormEvent) {
    event.preventDefault()
    if (hasPath && isSolo(path, me) && !isConfirming) return setIsConfirming(true)
    void send(async () => {
      await consoleApi.sendBudgetRequest({ amount_usd: amount, path: hasPath ? pathBody(path) : [], title: title.trim(), reason: reason.trim() })
      dialog.current?.close()
    })
  }
  return (
    <>
      <dialog ref={dialog} className="exception-dialog" onClose={onClose} aria-labelledby="ask-budget-title">
        <form
          onSubmit={save}
          onChange={() => {
            setError('')
            setIsConfirming(false)
          }}
        >
          <h2 id="ask-budget-title">예산 신청</h2>
          <label>
            제목
            <input autoFocus required maxLength={100} value={title} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label>
            {limit === null ? '필요한 월 한도 (달러)' : '추가 금액 (달러)'}
            <input required inputMode="decimal" aria-invalid={amount !== '' && !isValid} aria-describedby="budget-help" value={amount} onChange={(event) => setAmount(event.target.value.trim())} />
            <span id="budget-help" className={`small ${amount === '' || isValid ? 'muted' : 'over'}`}>
              {isValid ? `월 한도 ${now} → ${dollars(Number(limit) + Number(amount))}` : amount === '' ? `현재 월 한도 ${now} · 이번 달 사용 ${dollars(used)}` : '0보다 큰 금액, 소수 둘째 자리까지'}
            </span>
          </label>
          {isValid && stopsNow(limit, used, amount) && <p className="notice warn">이번 달 사용 {dollars(used)} · 승인 즉시 사용 중단</p>}
          <label>
            사유
            <textarea required maxLength={500} rows={2} value={reason} onChange={(event) => setReason(event.target.value)} />
          </label>
          {hasPath && (
            <fieldset>
              <legend>결재경로</legend>
              <PathSummary me={me} path={path} />
              {pathProblem(path) && <p className="small over">{pathProblem(path)}</p>}
              <button type="button" className="path-open" onClick={() => setIsRouting(true)}>
                <Plus size={16} aria-hidden /> 결재경로 지정
              </button>
            </fieldset>
          )}
          {error && (
            <p role="alert" className="notice danger">
              {error}
            </p>
          )}
          {isConfirming && (
            <p role="alert" className="notice warn">
              1인 결재로 신청하시겠습니까?
            </p>
          )}
          <div className="actions">
            <button type="button" onClick={() => (isConfirming ? setIsConfirming(false) : dialog.current?.close())}>
              {isConfirming ? '아니요' : '취소'}
            </button>
            <button type="submit" className="primary" disabled={isSending || !isValid || !title.trim() || !reason.trim() || (hasPath && pathProblem(path) !== '')}>
              {isConfirming ? '1인 결재로 신청' : '신청'}
            </button>
          </div>
        </form>
      </dialog>
      {isRouting && (
        <PathDialog
          me={me}
          path={path}
          onPick={(next) => {
            setPath(next)
            setError('')
            setIsConfirming(false)
          }}
          onClose={() => setIsRouting(false)}
        />
      )}
    </>
  )
}
