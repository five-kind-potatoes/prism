import { type FormEvent, useEffect, useRef, useState } from 'react'
import { reviewerOf } from './approvalPath'
import { type Inbox } from './ApprovalPage'
import { ApprovalTable } from './ApprovalTable'
import { consoleApi, type SecurityException } from './consoleApi'
import { ExceptionDetail } from './ExceptionDetail'
import { addDays, dayLabel, today } from './format'
import { useSend } from './KeyPage'
import { type Loading, useLoad, Waiting } from './load'
import { can } from './login'
import { stateOf } from './MyExceptionCard'
import { ExceptionDecision } from './ReceivedCard'
import { useToast } from './SecurityDialog'

export const EXCEPTION_PAGE = '보안/보안 예외 승인'

type Tab = 'review' | SecurityException['status']
/** 시작일을 넣어 최대 며칠까지 신청할 수 있는지. 서버와 같아야 한다 */
const MAX_DAYS = 30
const TABS: [Tab, string][] = [
  ['review', '승인 대기'],
  ['pending', '결재 중'],
  ['approved', '승인'],
  ['rejected', '반려'],
  ['canceled', '취소'],
]
const LABEL: Record<SecurityException['state'], string> = { pending: '결재 중', review: '관리자 승인 대기', scheduled: '시작 전', active: '적용 중', ended: '종료', rejected: '반려', canceled: '취소' }
const STYLE: Record<SecurityException['state'], 'approved' | 'rejected' | 'canceled'> = {
  pending: 'canceled',
  review: 'canceled',
  scheduled: 'approved',
  active: 'approved',
  ended: 'canceled',
  rejected: 'rejected',
  canceled: 'canceled',
}
export const itemNames = ({ items }: { items: { name: string }[] }) => items.map(({ name }) => name).join(', ')
const daysOf = (start: string, end: string) => Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000) + 1
/** 예: 1월 3일 ~ 1월 9일 (7일) */
export const periodLabel = (start: string, end: string) => `${start === end ? dayLabel(start) : `${dayLabel(start)} ~ ${dayLabel(end)}`} (${daysOf(start, end)}일)`

type Period = { start: string; end: string }
/** 달력에서 시작일과 종료일을 고르는 칸. limit을 주면 그 안에서만 고른다 */
export function PeriodFields({ period, limit, onChange }: { period: Period; limit?: Period; onChange: (period: Period) => void }) {
  const lastOf = (start: string) => limit?.end ?? addDays(start, MAX_DAYS - 1)
  function setStart(start: string) {
    if (!start) return
    const { end } = period
    onChange({ start, end: end < start ? start : end > lastOf(start) ? lastOf(start) : end })
  }
  return (
    <div className="exception-period">
      <label>
        시작일
        <input type="date" required min={limit?.start ?? today()} max={limit?.end} value={period.start} onChange={(event) => setStart(event.target.value)} />
      </label>
      <label>
        종료일
        <input type="date" required min={period.start} max={lastOf(period.start)} value={period.end} onChange={(event) => event.target.value && onChange({ ...period, end: event.target.value })} />
      </label>
      <p className="small muted">
        {daysOf(period.start, period.end)}일{!limit && ` (최대 ${MAX_DAYS}일)`}
      </p>
    </div>
  )
}

/** 직원들이 낸 보안 예외 신청을 모두 본다. 결재는 신청한 직원이 정한 사람이 전자결재에서 하고, 결재가 끝나면 보안 관리자가 여기서 승인해야 허용된다 */
export function SecurityExceptionPage({ inbox }: { inbox: Loading<Inbox> }) {
  const [tab, setTab] = useState<Tab>('review')
  const status = tab === 'review' ? 'pending' : tab // 결재 중인 것과 승인 대기를 서버는 함께 준다
  const loaded = useLoad(() => consoleApi.securityExceptions(status), status)
  const { data } = loaded
  const [toast, setMessage] = useToast()
  const canEdit = can('security.edit')
  const waiting = inbox.data?.reviews.length ?? 0
  const rows = data?.filter((r) => status !== 'pending' || r.state === tab)
  function refresh() {
    loaded.retry()
    inbox.retry() // 메뉴의 건수
  }
  return (
    <>
      <div className="filters">
        <div className="tabs" role="group" aria-label="상태">
          {TABS.map(([value, label]) => (
            <button key={value} aria-pressed={value === tab} onClick={() => setTab(value)}>
              {label} {value === 'review' && waiting > 0 && <span className="count">{waiting}</span>}
            </button>
          ))}
        </div>
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {rows && (
        <ApprovalTable
          key={tab}
          hasMyKind={false}
          hasReviewer
          exportAs={{ page: '보안 예외', state: TABS.find(([value]) => value === tab)![1] }}
          onBulkDone={tab === 'review' && canEdit ? refresh : undefined}
          rows={sorted(rows, status).map((r) => {
            const canApprove = r.is_requestable && !r.is_expired
            return {
              key: String(r.id),
              kind: 'exception',
              title: r.title,
              about: itemNames(r),
              reason: r.reason,
              name: r.name,
              team: r.team,
              at: r.created_at,
              reviewer: reviewerOf(r, '보안 관리자'),
              state: (r.state === 'pending' ? stateOf(r) : r.state === 'review' && !canApprove ? '반려만 가능' : LABEL[r.state]) + (r.is_solo ? ' · 1인 결재' : ''),
              stateStyle: r.state === 'review' && !canApprove ? 'warn' : STYLE[r.state],
              detail: (
                <Detail
                  request={r}
                  onDecide={refresh}
                  onStop={(isDone) => {
                    if (isDone) setMessage('예외 종료')
                    loaded.retry() // 그만둔 까닭이 다른 사람이 먼저 끝내서일 수 있다
                  }}
                />
              ),
              bulk:
                r.state === 'review' && canApprove
                  ? {
                      note: `허용 ${periodLabel(r.start_on < today() ? today() : r.start_on, r.end_on)}`,
                      hasInternalAI: r.has_internal_ai,
                      approve: (sendsTo) => consoleApi.approveSecurityException(r.id, sendsTo), // 신청한 기간 그대로
                    }
                  : undefined,
            }
          })}
        />
      )}
      {toast}
    </>
  )
}

/** 서버는 최근 것부터 준다. 기다리는 것은 오래된 것부터 보인다 */
const sorted = (requests: SecurityException[], status: SecurityException['status']) =>
  status === 'pending' ? [...requests].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)) : requests

function Detail({ request: r, onDecide, onStop }: { request: SecurityException; onDecide: () => void; onStop: (isDone: boolean) => void }) {
  const [isStopping, setIsStopping] = useState(false)
  return (
    <>
      <ExceptionDetail request={r} drafter={r.name} place={[r.team, r.employee_no].filter(Boolean).join(' · ')} />
      {r.state === 'review' && can('security.edit') && <ExceptionDecision request={r} isAdmin onDone={onDecide} />}
      {(r.state === 'active' || r.state === 'scheduled') && can('security.edit') && (
        <div className="paper-actions">
          <button onClick={() => setIsStopping(true)}>예외 종료</button>
        </div>
      )}
      {isStopping && (
        <StopDialog
          request={r}
          onClose={(isDone) => {
            setIsStopping(false)
            onStop(isDone)
          }}
        />
      )}
    </>
  )
}

function StopDialog({ request: r, onClose }: { request: SecurityException; onClose: (isDone: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const isDone = useRef(false)
  const { isSending, error, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      await consoleApi.stopSecurityException(r.id)
      isDone.current = true
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={() => onClose(isDone.current)} aria-labelledby="exception-title">
      <form onSubmit={save}>
        <h2 id="exception-title">{r.name} 보안 예외 종료</h2>
        <p>검사 재적용: {itemNames(r)}</p>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary reject" disabled={isSending}>
            종료
          </button>
        </div>
      </form>
    </dialog>
  )
}
