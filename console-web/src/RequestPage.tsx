import { Check, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { type BudgetRequest, budgetApi, type Organization, type RequestStatus } from './api'
import { DecisionDialog } from './DecisionDialog'
import { dayLabel, monthEnd, won } from './format'
import { LimitChange } from './LimitChange'
import type { Login } from './tempLogin'

const TABS: [RequestStatus | '', string][] = [
  ['pending', '승인 대기'],
  ['approved', '승인'],
  ['rejected', '반려'],
  ['canceled', '취소'],
  ['', '전체'],
]
const STATUS = { pending: '승인 대기', approved: '승인', rejected: '반려', canceled: '취소' }
const STEP = { pending: '승인 대기', approved: '승인', rejected: '반려', handed_over: '넘김 (팀 한도 부족)' }
const BUDGET_PAGE = `#${encodeURI('예산/예산 배분')}`

/** 지금 처리할 사람. 예: 개발팀 팀장 */
const approver = (request: BudgetRequest, role: BudgetRequest['approver_role']) => (role === 'admin' ? 'AX 관리자' : `${request.organization_name} 팀장`)

const amountOf = (r: BudgetRequest) => r.approved_amount_krw ?? r.requested_amount_krw

/** 팀 한도가 모자라 신청 금액 그대로는 승인할 수 없는지. 한도는 마지막 단계에서만 바뀌므로 그때만 본다. */
function isShort(r: BudgetRequest): boolean {
  const isLastStep = r.steps.filter((step) => step.status === 'pending').length === 1
  return r.status === 'pending' && isLastStep && r.max_increase_krw !== null && amountOf(r) > r.max_increase_krw
}

/** 끝난 신청에 "이번 달만"이라고 쓰면 오늘이 든 달로 읽힌다. 그래서 11월만처럼 달을 적는다. */
function periodLabel(r: BudgetRequest): string {
  if (r.period === 'permanent') return '계속'
  return r.status === 'pending' ? '이번 달만' : `${dayLabel(r.closed_at!).split('월')[0]}월만`
}

/** 금액 아래 한 줄. 언제까지 늘어나는지, 처리한 결과가 어떤지 */
function summary(r: BudgetRequest): string {
  if (r.status === 'pending') return r.period === 'this_month' ? `${dayLabel(monthEnd())}까지만 늘려 달라는 신청이에요.` : '이번 달부터 계속 늘려 달라는 신청이에요.'
  if (r.status !== 'approved') return `${periodLabel(r)} 늘려 달라고 신청한 금액이에요.`
  const cut = amountOf(r) < r.requested_amount_krw ? `신청한 ${won(r.requested_amount_krw)}에서 줄여서 승인했어요. ` : ''
  if (!r.ends_on) return `${cut}계속 적용돼요.`
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' })
  return `${cut}${dayLabel(r.ends_on)}${r.ends_on < today ? '에 끝났어요.' : '까지 적용돼요.'}`
}

export function RequestPage({ login }: { login: Login }) {
  const isAdmin = login.role === 'admin'
  const [status, setStatus] = useState<RequestStatus | ''>('pending')
  const [organizationId, setOrganizationId] = useState('')
  const [organizations, setOrganizations] = useState<Organization[]>([])
  const [requests, setRequests] = useState<BudgetRequest[] | null>(null)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [closed, setClosed] = useState<BudgetRequest | null>(null) // 방금 처리한 신청. 대기 목록에서 빠져도 결과를 보여준다
  const [decision, setDecision] = useState<'approve' | 'reject' | null>(null)
  const [version, setVersion] = useState(0)
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const detailArea = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (isAdmin) budgetApi(login.id).organizations().then(setOrganizations, (reason: Error) => setError(reason.message))
  }, [login.id, isAdmin, version])

  useEffect(() => {
    let isOld = false // 거르는 조건을 빠르게 바꿨을 때 늦게 온 옛 응답을 버린다
    budgetApi(login.id)
      .requests(status, organizationId)
      .then((list) => {
        if (isOld) return
        setRequests(list)
        setError('')
      })
      .catch((reason: Error) => !isOld && setError(reason.message))
    return () => {
      isOld = true
    }
  }, [login.id, status, organizationId, version])

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(''), 2500)
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    if (closed && !decision) detailArea.current?.focus() // 누른 버튼이 사라지므로 결과로 초점을 옮긴다
  }, [closed, decision])

  function filter(change: () => void) {
    change()
    setRequests(null)
    setSelectedId(null)
    setClosed(null)
    setVersion((v) => v + 1) // 이미 고른 조건을 다시 눌러도 새로 읽는다
  }

  function select(id: number) {
    setSelectedId(id)
    setClosed(null)
    if (matchMedia('(max-width: 1000px)').matches) {
      detailArea.current?.scrollIntoView({ block: 'start' })
      detailArea.current?.focus({ preventScroll: true })
    }
  }

  const selected = closed ?? requests?.find((r) => r.request_id === selectedId) ?? requests?.[0]

  return (
    <>
      <p className="muted intro">직원이 AI 사용 한도를 늘려 달라고 보낸 신청이에요. 승인하거나 반려해 주세요.</p>
      <div className="filters">
        <div className="tabs" role="group" aria-label="상태">
          {TABS.map(([value, label]) => (
            <button key={label} aria-pressed={value === status} onClick={() => filter(() => setStatus(value))}>
              {label}
            </button>
          ))}
        </div>
        {isAdmin && (
          <select aria-label="조직" value={organizationId} onChange={(event) => filter(() => setOrganizationId(event.target.value))}>
            <option value="">모든 조직</option>
            {organizations.map((o) => (
              <option key={o.organization_id} value={o.organization_id}>
                {o.name}
              </option>
            ))}
          </select>
        )}
      </div>

      {error && (
        <p role="alert" className="notice danger page-error">
          {error}
          <button onClick={() => setVersion(version + 1)}>다시 불러오기</button>
        </p>
      )}
      {!error && !requests && <p className="muted">불러오는 중</p>}
      {requests?.length === 0 && !closed && (
        <p className="card muted no-requests">{status === 'pending' ? '승인을 기다리는 신청이 없어요.' : '조건에 맞는 신청이 없어요.'}</p>
      )}

      {requests && selected && (
        <div className="split wide-list">
          <RequestList requests={requests} status={status} isAdmin={isAdmin} selectedId={selected.request_id} onSelect={select} />
          <div className="card" ref={detailArea} tabIndex={-1} role="region" aria-label="신청 상세">
            <Detail key={selected.request_id} request={selected} onDecide={setDecision} />
          </div>
        </div>
      )}

      {decision && selected && (
        <DecisionDialog
          kind={decision}
          request={selected}
          login={login}
          onClose={() => setDecision(null)}
          onStale={() => {
            // 그사이 다른 사람이 처리했다. 그 결과를 다시 읽어서 보여준다
            setClosed(selected)
            budgetApi(login.id)
              .requests('', '')
              .then((list) => setClosed(list.find((r) => r.request_id === selected.request_id) ?? selected))
              .catch(() => {})
            setVersion(version + 1)
          }}
          onDone={(result) => {
            setDecision(null)
            setClosed(result)
            setVersion(version + 1)
            const isHandedOver = result.status === 'pending' && result.steps.at(-2)?.status === 'handed_over'
            setToast(
              result.status === 'rejected' ? '반려했어요' : isHandedOver ? 'AX 관리자에게 넘겼어요' : result.status === 'pending' ? '승인했어요. 다음 승인자가 확인해요' : '승인했어요',
            )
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

/** 신청을 내가 처리할 것, 다른 사람을 기다리는 것, 끝난 것으로 나눠 보여준다. */
function RequestList(props: {
  requests: BudgetRequest[]
  status: RequestStatus | ''
  isAdmin: boolean
  selectedId: number
  onSelect: (id: number) => void
}) {
  const { requests, status, isAdmin, selectedId, onSelect } = props
  const groups = [
    { title: '내가 처리할 신청', isMine: true, items: requests.filter((r) => r.is_my_turn) },
    { title: '다른 사람 승인 대기', items: requests.filter((r) => r.status === 'pending' && !r.is_my_turn) },
    { title: status === '' ? '끝난 신청' : `${STATUS[status]}된 신청`, items: requests.filter((r) => r.status !== 'pending') },
  ]
  return (
    <section className="card tree" aria-label="신청 목록">
      {groups.map(
        ({ title, isMine, items }) =>
          (items.length > 0 || (isMine && status === 'pending')) && (
            <div key={title} className="group">
              <h2>
                {title} <span className={isMine ? 'count' : 'muted'}>{items.length}</span>
              </h2>
              {items.length === 0 && <p className="muted list-empty">모두 처리했어요.</p>}
              {items.map((r) => (
                <button key={r.request_id} className="node" aria-pressed={r.request_id === selectedId} onClick={() => onSelect(r.request_id)}>
                  <span className="row">
                    <span>{r.user_name}</span>
                    <span>
                      {(r.status === 'pending' || r.status === 'approved') && '+'}
                      {won(amountOf(r))}
                    </span>
                  </span>
                  <span className="row small muted">
                    <span>{[isAdmin && r.organization_name, periodLabel(r), dayLabel(r.created_at)].filter(Boolean).join(' · ')}</span>
                    {r.status === 'pending' && !r.is_my_turn && <span className="row-status">{r.approver_role === 'admin' ? 'AX 관리자' : '팀장'} 승인 대기</span>}
                    {r.status !== 'pending' && status === '' && <span className={`row-status request-text-${r.status}`}>{STATUS[r.status]}</span>}
                  </span>
                  <span className="small muted one-line">{r.reason}</span>
                  {r.is_my_turn && isShort(r) && <span className="small over">팀 한도 부족</span>}
                </button>
              ))}
            </div>
          ),
      )}
    </section>
  )
}

function Detail({ request: r, onDecide }: { request: BudgetRequest; onDecide: (kind: 'approve' | 'reject') => void }) {
  const isPending = r.status === 'pending'
  const amount = amountOf(r)
  return (
    <>
      <section>
        <div className="card-head">
          <h2>
            {r.user_name}
            <span className="muted">{r.organization_name}</span>
          </h2>
          {!isPending && <span className={`status request-${r.status}`}>{STATUS[r.status]}</span>}
        </div>
        <p>
          <strong>{isPending || r.status === 'approved' ? `+${won(amount)}` : won(amount)}</strong>
        </p>
        <p className="muted">{summary(r)}</p>
        <p className="muted small quote-label">신청 이유</p>
        <blockquote>{r.reason}</blockquote>
      </section>

      {isPending && (
        <section>
          <h2>한도 변화</h2>
          {r.monthly_limit_krw === null ? (
            <p className="notice warn">
              <span>
                지금 한도가 없는 직원이에요. <a href={BUDGET_PAGE}>예산 배분</a>에서 한도를 먼저 정해 주세요.
              </span>
            </p>
          ) : (
            <LimitChange used={r.used_krw} limit={r.monthly_limit_krw} after={r.monthly_limit_krw + amount} />
          )}
          <dl className="facts">
            <div>
              <dt>{r.user_name} 평소 한 달에 쓴 금액</dt>
              <dd>{r.average_used_krw === null ? '기록 없음' : won(r.average_used_krw)}</dd>
            </div>
            <div>
              <dt>{r.team_limit_name ?? r.organization_name} 이번 달 남은 한도</dt>
              <dd>{won(r.team_left_krw)}</dd>
            </div>
          </dl>
          {r.is_my_turn && isShort(r) && (
            <p className="notice warn">
              <span>
                팀 한도가 모자라서 {r.max_increase_krw! > 0 ? `${won(r.max_increase_krw)}까지만 승인할 수 있어요.` : '지금은 승인할 수 없어요.'}{' '}
                {r.approver_role === 'admin' ? (
                  <>
                    <a href={BUDGET_PAGE}>예산 배분</a>에서 조직 한도를 먼저 올려 주세요.
                  </>
                ) : (
                  '전체 예산을 맡은 AX 관리자에게 넘길 수 있어요.'
                )}
                {r.max_increase_krw! < r.team_left_krw! && <span className="small why">직원들에게 정해 준 한도를 모두 더한 금액도 팀 한도를 넘을 수 없어요.</span>}
              </span>
            </p>
          )}
          {r.is_my_turn && (
            <div className="actions">
              <button onClick={() => onDecide('reject')}>반려하기</button>
              <button
                className="primary"
                disabled={r.monthly_limit_krw === null || (r.approver_role === 'admin' && isShort(r) && r.max_increase_krw === 0)}
                onClick={() => onDecide('approve')}
              >
                {r.approver_role === 'team_lead' && isShort(r) && r.max_increase_krw === 0 ? '관리자에게 넘기기' : '승인하기'}
              </button>
            </div>
          )}
        </section>
      )}

      {/* 내가 처음 보는 신청이면 보여줄 진행 상황이 없다 */}
      {!(r.is_my_turn && r.steps[0].status === 'pending') && <Progress request={r} />}
    </>
  )
}

function Progress({ request: r }: { request: BudgetRequest }) {
  const current = r.status === 'pending' ? r.steps.findIndex((step) => step.status === 'pending') : -1
  return (
    <section>
      <h2>진행 상황</h2>
      <ol className="steps">
        <li className="done">
          <Check size={12} aria-hidden />
          <div>
            {r.user_name} 신청 <span className="muted small">{dayLabel(r.created_at)}</span>
          </div>
        </li>
        {r.steps.map((step, index) => {
          const isCurrent = index === current
          const isDone = step.status !== 'pending'
          // 팀장이 비어 있으면 AX 관리자가 처리하므로, 지금 단계는 서버가 알려 준 사람을 쓴다
          const name = step.decided_by_name ?? approver(r, isCurrent ? r.approver_role : step.approver_role)
          return (
            <li key={index} className={isCurrent ? 'current' : step.status === 'rejected' ? 'stopped' : isDone ? 'done' : ''}>
              {step.status === 'rejected' ? <X size={12} aria-hidden /> : isDone ? <Check size={12} aria-hidden /> : <i />}
              <div>
                {r.status === 'canceled' && !isDone ? '직원이 신청을 취소했어요' : isCurrent && r.is_my_turn ? '내 승인을 기다리고 있어요' : `${name} ${STEP[step.status]}`}
                {step.decided_at && <span className="muted small"> {dayLabel(step.decided_at)}</span>}
                {step.comment && <blockquote>{step.comment}</blockquote>}
              </div>
            </li>
          )
        })}
      </ol>
    </section>
  )
}
