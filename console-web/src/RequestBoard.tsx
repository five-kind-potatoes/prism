import { Check, X } from 'lucide-react'
import { type ComponentType, type ReactNode, useEffect, useRef, useState } from 'react'
import { ApiError, type ApprovalRequest, budgetApi, type Organization, type RequestStatus } from './api'
import type { DecisionProps } from './DecisionFrame'
import { dayLabel } from './format'
import type { Login } from './tempLogin'

type Decision = DecisionProps<never>['kind']

/** 신청 종류마다 다른 것 */
export type RequestView<T> = {
  intro: string
  load: (loginId: number, status: string, organizationId: string) => Promise<T[]>
  loadOne: (loginId: number, id: number) => Promise<T>
  /** 목록 한 줄. warning은 승인하기 전에 알아야 할 문제다 */
  row: (request: T) => { value: string; meta: string[]; warning?: string }
  /** 상세 맨 위의 큰 글자와 그 아래 한 줄 */
  headline: (request: T) => ReactNode
  summary: (request: T) => string
  /** 승인하면 무엇이 바뀌는지. 대기 중인 신청에만 보인다 */
  changeTitle: string
  Change: ComponentType<{ request: T }>
  approveButton: (request: T) => { label: string; isDisabled: boolean }
  Dialog: ComponentType<DecisionProps<T>>
}

const TABS: [RequestStatus | '', string][] = [
  ['pending', '승인 대기'],
  ['approved', '승인'],
  ['rejected', '반려'],
  ['canceled', '취소'],
  ['', '전체'],
]
const STATUS = { pending: '승인 대기', approved: '승인', rejected: '반려', canceled: '취소' }
const STEP = { pending: '승인 대기', approved: '승인', rejected: '반려', handed_over: '넘김 (팀 한도 부족)' }

/** 지금 처리할 사람. 예: 개발팀 팀장 */
const approver = (request: ApprovalRequest, role: ApprovalRequest['approver_role']) => (role === 'admin' ? 'AX 관리자' : `${request.organization_name} 팀장`)

/** 홈에서 눌렀는데 그사이 달라진 신청이면 알려 준다. */
function openedNotice(r: ApprovalRequest): string {
  if (r.status === 'canceled') return '직원이 취소한 신청이에요.'
  if (r.status !== 'pending') return '이미 처리된 신청이에요. 결과를 보여 드려요.'
  return r.is_my_turn ? '' : '지금은 다른 사람이 처리할 신청이에요.'
}

/** 신청 목록과 상세 화면. 증액과 고성능 업무 신청이 함께 쓴다. 신청마다 다른 내용은 view로 받는다. */
export function RequestBoard<T extends ApprovalRequest>(props: {
  login: Login
  view: RequestView<T>
  /** 홈에서 누른 신청. 열자마자 이 신청을 보여준다 */
  openId?: number
  /** 그 신청을 볼 수 없을 때 홈으로 돌아간다 */
  onMissing: (message: string) => void
}) {
  const { login, view, openId, onMissing } = props
  const isAdmin = login.role === 'admin'
  const [status, setStatus] = useState<RequestStatus | ''>('pending')
  const [organizationId, setOrganizationId] = useState('')
  const [organizations, setOrganizations] = useState<Organization[]>([])
  const [requests, setRequests] = useState<T[] | null>(null)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [opened, setOpened] = useState<T | null>(null) // 방금 처리했거나 홈에서 누른 신청. 목록에 없어도 보여준다
  const [notice, setNotice] = useState('')
  const [isOpening, setIsOpening] = useState(openId !== undefined)
  const [decision, setDecision] = useState<Decision | null>(null)
  const [version, setVersion] = useState(0)
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const detailArea = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (isAdmin) budgetApi(login.id).organizations().then(setOrganizations, (reason: Error) => setError(reason.message))
  }, [login.id, isAdmin, version])

  useEffect(() => {
    let isOld = false // 거르는 조건을 빠르게 바꿨을 때 늦게 온 옛 응답을 버린다
    view
      .load(login.id, status, organizationId)
      .then((list) => {
        if (isOld) return
        setRequests(list)
        setError('')
      })
      .catch((reason: Error) => !isOld && setError(reason.message))
    return () => {
      isOld = true
    }
  }, [view, login.id, status, organizationId, version])

  // 화면을 열 때 한 번만 읽는다. openId가 바뀌면 화면 전체가 새로 열린다
  useEffect(() => {
    if (openId === undefined) return
    let isOld = false
    view.loadOne(login.id, openId).then(
      (found) => {
        if (isOld) return
        setOpened(found)
        setNotice(openedNotice(found))
        setIsOpening(false)
      },
      (reason: Error) => {
        if (isOld) return
        if (reason instanceof ApiError && reason.code === 'not_found') onMissing('볼 수 없는 신청이에요. 신청이 없거나 볼 수 있는 권한이 바뀌었어요.')
        else setError(reason.message)
        setIsOpening(false)
      },
    )
    return () => {
      isOld = true
    }
  }, [])

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(''), 2500)
    return () => clearTimeout(timer)
  }, [toast])

  function showDetail() {
    // 좁은 화면에서는 상세가 목록 아래에 있어서 그쪽으로 옮겨 준다
    if (matchMedia('(max-width: 1000px)').matches) detailArea.current?.scrollIntoView({ block: 'start' })
    detailArea.current?.focus({ preventScroll: true })
  }

  const isReady = requests !== null && !isOpening
  useEffect(() => {
    if (opened && isReady && !decision) showDetail() // 누른 버튼이 사라지므로 결과로 초점을 옮긴다
  }, [opened, isReady, decision])

  function filter(change: () => void) {
    change()
    setRequests(null)
    setSelectedId(null)
    setOpened(null)
    setNotice('')
    setVersion((v) => v + 1) // 이미 고른 조건을 다시 눌러도 새로 읽는다
  }

  function select(id: number) {
    setSelectedId(id)
    setOpened(null)
    setNotice('')
    if (matchMedia('(max-width: 1000px)').matches) showDetail()
  }

  const selected = opened ?? requests?.find((r) => r.request_id === selectedId) ?? requests?.[0]

  return (
    <>
      <p className="muted intro">{view.intro}</p>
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
      {!error && !isReady && <p className="muted">불러오는 중</p>}
      {requests?.length === 0 && !opened && !isOpening && (
        <p className="card muted no-requests">{status === 'pending' ? '승인을 기다리는 신청이 없어요.' : '조건에 맞는 신청이 없어요.'}</p>
      )}

      {isReady && selected && (
        <div className="split wide-list">
          <RequestList view={view} requests={requests} status={status} isAdmin={isAdmin} selectedId={selected.request_id} onSelect={select} />
          <div className="card" ref={detailArea} tabIndex={-1} role="region" aria-label="신청 상세">
            {notice && (
              <p role="status" className="notice info">
                {notice}
              </p>
            )}
            <Detail key={selected.request_id} view={view} request={selected} onDecide={setDecision} />
          </div>
        </div>
      )}

      {decision && selected && (
        <view.Dialog
          kind={decision}
          request={selected}
          login={login}
          onClose={() => setDecision(null)}
          onStale={() => {
            // 그사이 다른 사람이 처리했다. 그 결과를 다시 읽어서 보여준다
            setOpened(selected)
            view.loadOne(login.id, selected.request_id).then(setOpened, () => {})
            setVersion(version + 1)
          }}
          onDone={(result) => {
            setDecision(null)
            setOpened(result)
            setNotice('')
            setVersion(version + 1)
            const isHandedOver = result.steps.at(-2)?.status === 'handed_over'
            setToast(
              result.status === 'rejected' ? '반려했어요' : result.status === 'approved' ? '승인했어요' : isHandedOver ? 'AX 관리자에게 넘겼어요' : '승인했어요. 다음 승인자가 확인해요',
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
function RequestList<T extends ApprovalRequest>(props: {
  view: RequestView<T>
  requests: T[]
  status: RequestStatus | ''
  isAdmin: boolean
  selectedId: number
  onSelect: (id: number) => void
}) {
  const { view, requests, status, isAdmin, selectedId, onSelect } = props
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
              {items.map((r) => {
                const { value, meta, warning } = view.row(r)
                return (
                  <button key={r.request_id} className="node" aria-pressed={r.request_id === selectedId} onClick={() => onSelect(r.request_id)}>
                    <span className="row">
                      <span className="fixed">{r.user_name}</span>
                      <span className="one-line">{value}</span>
                    </span>
                    <span className="row small muted">
                      <span>{(isAdmin ? [r.organization_name, ...meta] : meta).join(' · ')}</span>
                      {r.status === 'pending' && !r.is_my_turn && <span className="fixed">{r.approver_role === 'admin' ? 'AX 관리자' : '팀장'} 승인 대기</span>}
                      {r.status !== 'pending' && status === '' && <span className={`fixed request-text-${r.status}`}>{STATUS[r.status]}</span>}
                    </span>
                    <span className="small muted one-line">{r.reason}</span>
                    {r.is_my_turn && warning && <span className="small over">{warning}</span>}
                  </button>
                )
              })}
            </div>
          ),
      )}
    </section>
  )
}

function Detail<T extends ApprovalRequest>(props: { view: RequestView<T>; request: T; onDecide: (kind: Decision) => void }) {
  const { view, request: r, onDecide } = props
  const isPending = r.status === 'pending'
  const { label, isDisabled } = view.approveButton(r)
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
        <p>{view.headline(r)}</p>
        <p className="muted">{view.summary(r)}</p>
        <p className="muted small quote-label">신청 이유</p>
        <blockquote>{r.reason}</blockquote>
      </section>

      {isPending && (
        <section>
          <h2>{view.changeTitle}</h2>
          <view.Change request={r} />
          {r.is_my_turn && (
            <div className="actions">
              <button onClick={() => onDecide('reject')}>반려하기</button>
              <button className="primary" disabled={isDisabled} onClick={() => onDecide('approve')}>
                {label}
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

function Progress({ request: r }: { request: ApprovalRequest }) {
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
