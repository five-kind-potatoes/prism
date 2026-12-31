import { type FormEvent, useEffect, useRef, useState } from 'react'
import { consoleApi, type SecurityException } from './consoleApi'
import { addDays, dayLabel, timeLabel, today } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { useToast } from './SecurityDialog'

export const EXCEPTION_PAGE = '보안/보안 예외 신청'

type Status = SecurityException['status']
type Kind = 'approve' | 'reject' | 'stop'
/** 고를 수 있는 기간. 승인한 날도 하루로 센다. 서버는 30일까지 받는다 */
export const DAYS = [1, 3, 7, 30]
const TABS: [Status, string][] = [
  ['pending', '승인 대기'],
  ['approved', '승인'],
  ['rejected', '반려'],
  ['canceled', '취소'],
]
const LABEL: Record<SecurityException['state'], string> = { pending: '승인 대기', active: '적용 중', ended: '종료', rejected: '반려', canceled: '취소' }
const STYLE: Record<SecurityException['state'], string> = { pending: 'canceled', active: 'approved', ended: 'canceled', rejected: 'rejected', canceled: 'canceled' }
const DONE: Record<Kind, string> = { approve: '승인 완료', reject: '반려 완료', stop: '예외 종료' }
export const daysLabel = (days: number) => (days === 1 ? '승인 당일' : `${days}일`)

/** 직원이 검사 대상 하나를 며칠만 풀어 달라고 낸 신청. 승인하면 그 직원에게만 적용된다 */
export function SecurityExceptionPage() {
  const [status, setStatus] = useState<Status>('pending')
  const loaded = useLoad(() => consoleApi.securityExceptions(status), status)
  const { data } = loaded
  const [picked, setPicked] = useState<number | null>(null)
  const [kind, setKind] = useState<Kind | null>(null)
  const [toast, setMessage] = useToast()
  const detail = useRef<HTMLDivElement>(null)
  const selected = data?.find(({ id }) => id === picked) ?? data?.[0]

  function pick(id: number) {
    setPicked(id)
    // 좁은 화면에서는 상세가 목록 아래에 있다
    if (matchMedia('(max-width: 1000px)').matches) requestAnimationFrame(() => detail.current?.scrollIntoView({ block: 'start' }))
  }
  return (
    <>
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
      {data?.length === 0 && <p className="card muted no-requests">신청 없음</p>}
      {data && selected && (
        <div className="split wide-list">
          <section className="card tree" aria-label="신청 목록">
            <div className="group">
              {data.map((r) => (
                <button key={r.id} className="node" aria-pressed={r === selected} onClick={() => pick(r.id)}>
                  <span className="row">
                    <span className="fixed">{r.name}</span>
                    <span className="one-line">{r.item}</span>
                  </span>
                  <span className="small muted one-line">{[r.team, timeLabel(r.created_at)].filter(Boolean).join(' · ')}</span>
                  <span className="small muted one-line">{r.reason}</span>
                </button>
              ))}
            </div>
          </section>
          <div className="card" ref={detail} role="region" aria-label="신청 상세">
            <Detail request={selected} onDecide={setKind} />
          </div>
        </div>
      )}
      {kind && selected && (
        <DecisionDialog
          key={selected.id}
          kind={kind}
          request={selected}
          onClose={(isDone) => {
            setKind(null)
            if (isDone) setMessage(DONE[kind])
            loaded.retry() // 그만둔 까닭이 다른 사람이 먼저 처리해서일 수 있다
          }}
        />
      )}
      {toast}
    </>
  )
}

function Detail({ request: r, onDecide }: { request: SecurityException; onDecide: (kind: Kind) => void }) {
  const canDecide = can('security.edit')
  const facts: [string, string][] = [
    ['검사 대상', r.item],
    ['신청 기간', daysLabel(r.days)],
    ['신청일', timeLabel(r.created_at)],
  ]
  if (r.status !== 'pending') {
    if (r.through) facts.push(['허용 마지막 날', dayLabel(r.through)])
    facts.push(['처리', `${r.status === 'canceled' ? r.name : r.decided_by} · ${timeLabel(r.closed_at!)}`])
    if (r.stopped_at) facts.push(['중도 종료', `${r.stopped_by} · ${timeLabel(r.stopped_at)}`])
  }
  return (
    <>
      <section>
        <div className="card-head">
          <h2>
            {r.name}
            <span className="muted">{[r.team, r.employee_no].filter(Boolean).join(' · ')}</span>
          </h2>
          {r.state !== 'pending' && <span className={`status request-${STYLE[r.state]}`}>{LABEL[r.state]}</span>}
        </div>
        <dl className="facts">
          {facts.map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <p className="muted small quote-label">신청 사유</p>
        <blockquote>{r.reason}</blockquote>
        {r.comment && (
          <>
            <p className="muted small quote-label">반려 사유</p>
            <blockquote>{r.comment}</blockquote>
          </>
        )}
      </section>
      {r.state === 'pending' && (
        <section>
          {r.is_requestable ? <p className="muted">승인 시 이 직원에게만 {r.item} 검사 예외 적용</p> : <p className="notice warn">삭제되었거나 예외를 줄 수 없는 검사 대상. 반려만 가능</p>}
          {canDecide && (
            <div className="actions">
              <button onClick={() => onDecide('reject')}>반려</button>
              <button className="primary" disabled={!r.is_requestable} onClick={() => onDecide('approve')}>
                승인
              </button>
            </div>
          )}
        </section>
      )}
      {r.state === 'active' && canDecide && (
        <section>
          <div className="actions">
            <span />
            <button onClick={() => onDecide('stop')}>예외 종료</button>
          </div>
        </section>
      )}
    </>
  )
}

function DecisionDialog({ kind, request: r, onClose }: { kind: Kind; request: SecurityException; onClose: (isDone: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const isDone = useRef(false)
  const [days, setDays] = useState(r.days)
  const [comment, setComment] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const name = { approve: '승인', reject: '반려', stop: '종료' }[kind]

  function save(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      if (kind === 'approve') await consoleApi.approveSecurityException(r.id, days)
      else if (kind === 'reject') await consoleApi.rejectSecurityException(r.id, comment.trim())
      else await consoleApi.stopSecurityException(r.id)
      isDone.current = true
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={() => onClose(isDone.current)} aria-labelledby="exception-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="exception-title">
          {r.name} · {r.item} 예외 {name}
        </h2>
        {kind === 'approve' && (
          <label>
            허용 기간
            <select autoFocus value={days} onChange={(event) => setDays(Number(event.target.value))}>
              {/* 신청한 기간보다 길게 줄 수 없다 */}
              {[...new Set([...DAYS, r.days])]
                .filter((n) => n <= r.days)
                .sort((a, b) => a - b)
                .map((n) => (
                  <option key={n} value={n}>
                    {daysLabel(n)}
                  </option>
                ))}
            </select>
            <span className="small muted">{dayLabel(addDays(today(), days - 1))}까지 허용, 이후 자동 종료</span>
          </label>
        )}
        {kind === 'reject' && (
          <label>
            반려 사유
            <textarea autoFocus required maxLength={500} rows={3} placeholder="직원에게 표시" value={comment} onChange={(event) => setComment(event.target.value)} />
          </label>
        )}
        {kind === 'stop' && <p>다음 질문부터 {r.item} 검사 다시 적용</p>}
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className={kind === 'approve' ? 'primary' : 'primary reject'} disabled={isSending || (kind === 'reject' && !comment.trim())}>
            {name}
          </button>
        </div>
      </form>
    </dialog>
  )
}
