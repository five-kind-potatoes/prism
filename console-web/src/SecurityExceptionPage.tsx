import { type FormEvent, useEffect, useRef, useState } from 'react'
import { PathProgress } from './approvalPath'
import { consoleApi, type SecurityException } from './consoleApi'
import { addDays, dayLabel, timeLabel, today } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { useToast } from './SecurityDialog'

export const EXCEPTION_PAGE = '보안/보안 예외 승인'

type Status = SecurityException['status']
/** 시작일을 넣어 최대 며칠까지 신청할 수 있는지. 서버와 같아야 한다 */
const MAX_DAYS = 30
const TABS: [Status, string][] = [
  ['pending', '승인 대기'],
  ['approved', '승인'],
  ['rejected', '반려'],
  ['canceled', '취소'],
]
const LABEL: Record<SecurityException['state'], string> = { pending: '승인 대기', scheduled: '시작 전', active: '적용 중', ended: '종료', rejected: '반려', canceled: '취소' }
const STYLE: Record<SecurityException['state'], string> = { pending: 'canceled', scheduled: 'approved', active: 'approved', ended: 'canceled', rejected: 'rejected', canceled: 'canceled' }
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
        {daysOf(period.start, period.end)}일간 허용{limit ? ', 신청 기간 안에서 변경 가능' : `, 최대 ${MAX_DAYS}일`}
      </p>
    </div>
  )
}

/** 직원들이 낸 보안 예외 신청을 모두 본다. 결재는 신청한 직원이 정한 사람이 '보안 예외 신청' 화면에서 하고, 여기서는 적용 중인 예외를 일찍 끝낼 수 있다 */
export function SecurityExceptionPage() {
  const [status, setStatus] = useState<Status>('pending')
  const loaded = useLoad(() => consoleApi.securityExceptions(status), status)
  const { data } = loaded
  const [picked, setPicked] = useState<number | null>(null)
  const [isStopping, setIsStopping] = useState(false)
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
                    <span className="one-line">{itemNames(r)}</span>
                  </span>
                  <span className="small muted one-line">{[r.team, timeLabel(r.created_at), r.is_solo && '1인 결재'].filter(Boolean).join(' · ')}</span>
                  <span className="small muted one-line">{r.reason}</span>
                </button>
              ))}
            </div>
          </section>
          <div className="card" ref={detail} role="region" aria-label="신청 상세">
            <Detail request={selected} onStop={() => setIsStopping(true)} />
          </div>
        </div>
      )}
      {isStopping && selected && (
        <StopDialog
          key={selected.id}
          request={selected}
          onClose={(isDone) => {
            setIsStopping(false)
            if (isDone) setMessage('예외 종료')
            loaded.retry() // 그만둔 까닭이 다른 사람이 먼저 끝내서일 수 있다
          }}
        />
      )}
      {toast}
    </>
  )
}

function Detail({ request: r, onStop }: { request: SecurityException; onStop: () => void }) {
  const facts: [string, string][] = [
    ['검사 대상', itemNames(r)],
    ['신청 기간', periodLabel(r.start_on, r.end_on)],
  ]
  if (r.since) facts.push(['허용 기간', periodLabel(r.since, r.through!)])
  if (r.stopped_at) facts.push(['중도 종료', `${r.stopped_by} · ${timeLabel(r.stopped_at)}`])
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
      <section>
        <h2>결재 진행 {r.is_solo && <span className="status request-canceled">1인 결재</span>}</h2>
        <PathProgress drafter={r.name} request={r} />
      </section>
      {(r.state === 'active' || r.state === 'scheduled') && can('security.edit') && (
        <section>
          <div className="actions">
            <span />
            <button onClick={onStop}>예외 종료</button>
          </div>
        </section>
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
        <p>다음 질문부터 {itemNames(r)} 검사 다시 적용</p>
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
