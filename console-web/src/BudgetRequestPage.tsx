import { Check } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { type Org, toOrg } from './budgetMath'
import { BUDGET_PAGE } from './BudgetPage'
import { type BudgetRequest, consoleApi, type EmployeeUsage } from './consoleApi'
import { dollars, timeLabel } from './format'
import { useSend } from './KeyPage'
import { LimitChange, NewLimit } from './LimitChange'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { pageLink } from './menu'

export const BUDGET_REQUEST_PAGE = '예산/예산 신청'

type Status = BudgetRequest['status']
const TABS: [Status, string][] = [
  ['pending', '승인 대기'],
  ['approved', '승인'],
  ['rejected', '반려'],
  ['canceled', '취소'],
]
const LABEL = Object.fromEntries(TABS) as Record<Status, string>

const load = async (status: Status) => {
  const [requests, teams, usage, services, employees] = await Promise.all([
    consoleApi.budgetRequests(status),
    consoleApi.teams(),
    consoleApi.usage(),
    consoleApi.services(),
    consoleApi.employeeLimits(),
  ])
  const orgs = new Map(teams.flatMap((team) => usage.filter((u) => u.team_id === team.id).map((u) => [team.id, toOrg(team, u, services, employees)] as const)))
  return { requests, orgs, people: new Map(employees.map((e) => [e.id, e])) }
}
const amountOf = (r: BudgetRequest) => `+${dollars(r.approved_usd ?? r.amount_usd)}`

/** 직원이 자기 한도를 올려 달라고 낸 신청. 맡은 조직의 것만 서버가 보낸다 */
export function BudgetRequestPage() {
  const [status, setStatus] = useState<Status>('pending')
  const loaded = useLoad(() => load(status), status)
  const { data } = loaded
  const [picked, setPicked] = useState<number | null>(null)
  const [kind, setKind] = useState<'approve' | 'reject' | null>(null)
  const [toast, setToast] = useState('')
  const detail = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(''), 2500)
    return () => clearTimeout(timer)
  }, [toast])
  const selected = data?.requests.find(({ id }) => id === picked) ?? data?.requests[0]
  const person = selected && data?.people.get(selected.account_id)

  function pick(id: number) {
    setPicked(id)
    // 좁은 화면에서는 상세가 목록 아래에 있다
    if (matchMedia('(max-width: 1000px)').matches) requestAnimationFrame(() => detail.current?.scrollIntoView({ block: 'start' }))
  }
  return (
    <>
      <p className="muted intro">직원이 본인의 월 한도를 올려 달라고 보낸 신청이에요. 팀, 본부, 회사의 예산은 바뀌지 않아요.</p>
      <div className="filters">
        <div className="tabs" role="group" aria-label="상태">
          {TABS.map(([value, label]) => (
            <button key={value} aria-pressed={value === status} onClick={() => setStatus(value)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data?.requests.length === 0 && <p className="card muted no-requests">{status === 'pending' ? '승인을 기다리는 신청이 없어요.' : `${LABEL[status]}된 신청이 없어요.`}</p>}
      {data && selected && (
        <div className="split wide-list">
          <section className="card tree" aria-label="신청 목록">
            <div className="group">
              {data.requests.map((r) => (
                <button key={r.id} className="node" aria-pressed={r === selected} onClick={() => pick(r.id)}>
                  <span className="row">
                    <span className="fixed">{r.name}</span>
                    <span className="one-line">{amountOf(r)}</span>
                  </span>
                  <span className="small muted one-line">
                    {r.team} · {timeLabel(r.created_at)}
                  </span>
                  <span className="small muted one-line">{r.reason}</span>
                </button>
              ))}
            </div>
          </section>
          <div className="card" ref={detail} role="region" aria-label="신청 상세">
            <Detail request={selected} person={person} org={data.orgs.get(selected.team_id)} onDecide={setKind} />
          </div>
        </div>
      )}
      {kind && selected && (
        <DecisionDialog
          key={selected.id}
          kind={kind}
          request={selected}
          person={person}
          onClose={(done) => {
            setKind(null)
            if (done) setToast(kind === 'approve' ? '승인했어요' : '반려했어요')
            loaded.retry() // 그만둔 까닭이 다른 사람이 먼저 처리해서일 수 있다
          }}
        />
      )}
      <div role="status" className="toast-area">
        {toast && (
          <span className="toast">
            <Check size={16} aria-hidden /> {toast}
          </span>
        )}
      </div>
    </>
  )
}

function Detail({ request: r, person, org, onDecide }: { request: BudgetRequest; person?: EmployeeUsage; org?: Org; onDecide: (kind: 'approve' | 'reject') => void }) {
  const limit = person?.limit_usd ?? null
  const left = org?.ownLeft ?? null
  return (
    <>
      <section>
        <div className="card-head">
          <h2>
            {r.name}
            <span className="muted">{r.team}</span>
          </h2>
          {r.status !== 'pending' && <span className={`status request-${r.status}`}>{LABEL[r.status]}</span>}
        </div>
        <p>
          <strong>{amountOf(r)}</strong>
          {r.approved_usd !== null && Number(r.approved_usd) < Number(r.amount_usd) && <span className="muted"> 신청한 금액은 {dollars(r.amount_usd)}</span>}
        </p>
        <p className="muted small quote-label">신청 이유</p>
        <blockquote>{r.reason}</blockquote>
      </section>
      {r.status === 'pending' ? (
        <section>
          <h2>한도 변화</h2>
          {!person ? (
            <p className="notice warn">지금은 이 팀에서 쓰고 있는 직원이 아니라서 승인할 수 없어요.</p>
          ) : limit === null ? (
            <NewLimit amount={Number(r.amount_usd)} used={Number(person.used_usd)} />
          ) : (
            <LimitChange used={Number(person.used_usd)} limit={Number(limit)} after={Number(limit) + Number(r.amount_usd)} />
          )}
          <dl className="facts">
            <div>
              <dt>이 팀이 더 쓸 수 있는 금액</dt>
              <dd>{!org ? '알 수 없음' : left === null ? '제한 없음' : dollars(Math.max(left.usd, 0))}</dd>
            </div>
            <div>
              <dt>적용되는 때</dt>
              <dd>승인하면 바로. 다음 달에도 이어져요</dd>
            </div>
          </dl>
          {left && left.usd < Number(r.amount_usd) && (
            <p className="notice warn">
              <span>
                {left.by}이 신청한 금액보다 적게 남았어요. 한도를 올려도 예산이 끝나면 막혀요. <a href={pageLink(BUDGET_PAGE)}>예산 배분 보기</a>
              </span>
            </p>
          )}
          {can('budget.edit', r.team_id) && (
            <div className="actions">
              <button onClick={() => onDecide('reject')}>반려하기</button>
              <button className="primary" disabled={!person} onClick={() => onDecide('approve')}>
                승인하기
              </button>
            </div>
          )}
        </section>
      ) : (
        <section>
          <h2>처리 결과</h2>
          <dl className="facts">
            <div>
              <dt>{r.status === 'canceled' ? '취소한 사람' : '처리한 사람'}</dt>
              <dd>{r.status === 'canceled' ? r.name : r.decided_by}</dd>
            </div>
            <div>
              <dt>처리한 때</dt>
              <dd>{timeLabel(r.closed_at!)}</dd>
            </div>
            {r.limit_usd !== null && (
              <div>
                <dt>승인한 뒤의 한도</dt>
                <dd>{dollars(r.limit_usd)}</dd>
              </div>
            )}
          </dl>
          {r.comment && (
            <>
              <p className="muted small quote-label">반려 이유</p>
              <blockquote>{r.comment}</blockquote>
            </>
          )}
        </section>
      )}
    </>
  )
}

export function DecisionDialog({ kind, request: r, person, onClose }: { kind: 'approve' | 'reject'; request: BudgetRequest; person?: EmployeeUsage; onClose: (isDone: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const isDone = useRef(false)
  const highest = Number(r.amount_usd)
  const isNew = person?.limit_usd === null // 한도가 없던 직원이라 승인한 금액이 새 한도가 된다
  const limit = Number(person?.limit_usd ?? 0)
  const [amount, setAmount] = useState(String(highest))
  const [comment, setComment] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const isApproval = kind === 'approve'
  const isValid = /^\d{1,7}(\.\d{1,2})?$/.test(amount) && Number(amount) > 0 && Number(amount) <= highest

  function save(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      if (isApproval) await consoleApi.approveBudgetRequest(r, amount, person!.limit_usd)
      else await consoleApi.rejectBudgetRequest(r, comment.trim())
      isDone.current = true
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={() => onClose(isDone.current)} aria-labelledby="decision-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="decision-title">
          {r.name} 신청 {isApproval ? '승인' : '반려'}
        </h2>
        {isApproval ? (
          <label>
            {isNew ? '정할 월 한도 (달러)' : '올려 줄 금액 (달러)'}
            <input autoFocus required inputMode="decimal" aria-invalid={!isValid} aria-describedby="decision-help" value={amount} onChange={(event) => setAmount(event.target.value.trim())} />
            <span id="decision-help" className={`small ${isValid ? 'muted' : 'over'}`}>
              {isValid ? (
                isNew ? (
                  <NewLimit amount={Number(amount)} used={Number(person.used_usd)} />
                ) : (
                  `월 한도가 ${dollars(limit)}에서 ${dollars(limit + Number(amount))}로 바뀌어요.`
                )
              ) : (
                `0보다 크고 ${dollars(highest)}를 넘지 않는 금액을 적어 주세요.`
              )}
            </span>
          </label>
        ) : (
          <label>
            반려 이유
            <textarea autoFocus required maxLength={500} rows={3} placeholder="직원에게 보이는 글이에요" value={comment} onChange={(event) => setComment(event.target.value)} />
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
          <button type="submit" className={isApproval ? 'primary' : 'primary reject'} disabled={isSending || (isApproval ? !isValid : !comment.trim())}>
            {isApproval ? '승인' : '반려'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
