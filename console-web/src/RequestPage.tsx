import { ArrowRight, Check } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { type BudgetRequest, budgetApi, type Organization, type RequestStatus } from './api'
import { DecisionDialog } from './DecisionDialog'
import { dayLabel, won } from './format'
import { Meter } from './Meter'
import type { Login } from './tempLogin'

const TABS: [RequestStatus | '', string][] = [
  ['pending', '대기'],
  ['approved', '승인'],
  ['rejected', '반려'],
  ['canceled', '취소'],
  ['', '전체'],
]
const STATUS = { pending: '대기', approved: '승인', rejected: '반려', canceled: '취소' }
const STEP = { pending: '대기 중', approved: '승인', rejected: '반려', handed_over: 'AX 관리자에게 넘김' }
const PERIOD = { this_month: '이번 달만', permanent: '계속' }
const SAVED = { approve: '승인했어요', handOver: 'AX 관리자에게 넘겼어요', reject: '반려했어요' }

/** 지금 처리할 사람. 예: 개발팀 팀장 */
const approver = (request: BudgetRequest, role: BudgetRequest['approver_role']) => (role === 'admin' ? 'AX 관리자' : `${request.organization_name} 팀장`)

const isShort = (r: BudgetRequest) =>
  r.status === 'pending' && r.team_left_krw !== null && (r.approved_amount_krw ?? r.requested_amount_krw) > r.team_left_krw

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
        <p className="card muted no-requests">{status === 'pending' ? '기다리는 신청이 없어요.' : '조건에 맞는 신청이 없어요.'}</p>
      )}

      {requests && selected && (
        <div className="split wide-list">
          <section className="card tree" aria-label="신청 목록">
            <h2>
              신청 <span className="muted">{requests.length}건</span>
            </h2>
            {requests.length === 0 && <p className="muted list-empty">남은 신청이 없어요.</p>}
            {requests.map((r) => (
              <button key={r.request_id} className="node" aria-pressed={r.request_id === selected.request_id} onClick={() => select(r.request_id)}>
                <span className="row">
                  <span>{r.user_name}</span>
                  <span>
                    <span className="small muted">{PERIOD[r.period]}</span> +{won(r.approved_amount_krw ?? r.requested_amount_krw)}
                  </span>
                </span>
                <span className="small muted one-line">{r.reason}</span>
                <span className="row small muted">
                  <span>
                    {r.organization_name} · {dayLabel(r.created_at)}
                  </span>
                  {r.is_my_turn ? <span className="my-turn">내 차례</span> : <span>{r.approver_role ? `${approver(r, r.approver_role)} 차례` : STATUS[r.status]}</span>}
                </span>
                {isShort(r) && <span className="small over">팀 한도 부족</span>}
              </button>
            ))}
          </section>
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
            setToast(result.status === 'rejected' ? SAVED.reject : result.steps.at(-2)?.status === 'handed_over' && result.status === 'pending' ? SAVED.handOver : SAVED.approve)
            setTimeout(() => detailArea.current?.focus()) // 누른 버튼이 사라지므로 결과로 초점을 옮긴다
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

function Detail({ request: r, onDecide }: { request: BudgetRequest; onDecide: (kind: 'approve' | 'reject') => void }) {
  const isPending = r.status === 'pending'
  const amount = r.approved_amount_krw ?? r.requested_amount_krw
  const after = (r.monthly_limit_krw ?? 0) + amount
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' })
  return (
    <>
      <section>
        <div className="card-head">
          <h2>
            {r.user_name}
            <span className="muted">{r.organization_name}</span>
          </h2>
          <span className={`status request-${r.status}`}>{STATUS[r.status]}</span>
        </div>
        <div className="muted small">{r.status === 'approved' ? '승인한 금액' : '늘려 달라고 한 금액'}</div>
        <div className="figures">
          <p>
            <strong>+{won(amount)}</strong> <span className="muted">{PERIOD[r.period]}</span>
          </p>
          {isPending && r.monthly_limit_krw !== null && (
            <p className="change">
              <span className="muted">월 한도 {won(r.monthly_limit_krw)}</span>
              <ArrowRight size={14} aria-label="에서" />
              {won(after)}
            </p>
          )}
        </div>
        {r.approved_amount_krw !== null && r.approved_amount_krw < r.requested_amount_krw && (
          <p className="muted">신청 금액 {won(r.requested_amount_krw)}에서 줄여서 승인했어요.</p>
        )}
        {r.ends_on && <p className="muted">{dayLabel(r.ends_on)}{r.ends_on < today ? '에 증액 기간이 끝났어요.' : '까지 늘어나고, 다음 날 원래 한도로 돌아가요.'}</p>}
        <h3 className="gap">신청 사유</h3>
        <p className="reason">{r.reason}</p>
      </section>

      <section>
        <h3>이번 달 사용 상황</h3>
        <dl className="facts">
          <div>
            <dt>{r.user_name} 쓴 금액</dt>
            <dd>
              {won(r.used_krw)}
              {r.usage_percent !== null && <span className="muted"> / {won(r.monthly_limit_krw)} ({r.usage_percent}%)</span>}
            </dd>
            <dd>
              <Meter percent={r.usage_percent} step={r.limit_step} label={`${r.user_name} 한도 사용률`} />
            </dd>
            {isPending && r.usage_percent !== null && r.usage_percent > 0 && (
              <dd className="small muted">승인하면 {Math.floor((r.used_krw / after) * 100)}%로 내려가요</dd>
            )}
          </div>
          <div>
            <dt>평소 사용량</dt>
            <dd>{r.average_used_krw === null ? '기록 없음' : won(r.average_used_krw)}</dd>
            <dd className="small muted">지난 석 달의 한 달 평균</dd>
          </div>
          <div>
            <dt>{r.team_limit_name ?? r.organization_name} 남은 한도</dt>
            <dd className={isShort(r) ? 'over' : ''}>{won(r.team_left_krw)}</dd>
            {isShort(r) && <dd className="small over">신청 금액보다 적어요</dd>}
          </div>
        </dl>
      </section>

      <section>
        <h3>승인 단계</h3>
        <ol className="steps">
          {r.steps.map((step, index) => {
            // 팀장이 비어 있으면 AX 관리자 차례가 되므로, 대기 중인 첫 단계는 서버가 알려 준 차례를 쓴다
            const isCurrent = isPending && r.steps.findIndex((s) => s.status === 'pending') === index
            return (
              <li key={index}>
                <div className="row">
                  <span>{step.decided_by_name ?? approver(r, isCurrent ? r.approver_role : step.approver_role)}</span>
                  <span className={isCurrent ? 'my-turn' : 'muted'}>{isCurrent ? '지금 차례' : r.status === 'canceled' && step.status === 'pending' ? '신청 취소됨' : STEP[step.status]}</span>
                </div>
                {step.decided_at && <div className="muted small">{dayLabel(step.decided_at)}</div>}
                {step.comment && <p className="reason">{step.comment}</p>}
              </li>
            )
          })}
        </ol>
        {r.is_my_turn && (
          <div className="actions">
            <button onClick={() => onDecide('reject')}>반려</button>
            <button className="primary" onClick={() => onDecide('approve')}>
              승인
            </button>
          </div>
        )}
      </section>
    </>
  )
}
