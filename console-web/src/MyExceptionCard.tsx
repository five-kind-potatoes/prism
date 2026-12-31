import { type FormEvent, useEffect, useRef, useState } from 'react'
import { consoleApi, type MySecurityException } from './consoleApi'
import { dayLabel, timeLabel } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { DAYS, daysLabel } from './SecurityExceptionPage'

type Data = Awaited<ReturnType<typeof consoleApi.mySecurityExceptions>>

const isOpen = ({ state }: MySecurityException) => state === 'pending' || state === 'active'

function titleOf(r: MySecurityException): string {
  if (r.state === 'pending') return `${r.item} · 승인 대기`
  if (r.state === 'active') return `${r.item} · ${dayLabel(r.through!)}까지 허용`
  return `${r.item} · ${r.state === 'rejected' ? '반려' : '종료'}`
}

/** 내 페이지의 보안 예외 신청. 막히거나 가려지는 정보를 며칠만 쓰게 해 달라고 보안 관리자에게 신청한다 */
export function MyExceptionCard() {
  const loaded = useLoad(consoleApi.mySecurityExceptions)
  const [isAsking, setIsAsking] = useState(false)
  const { data } = loaded
  // 기다리거나 적용 중인 것은 모두, 끝난 것은 마지막 하나만 보여 준다
  const last = data?.requests.find((r) => !isOpen(r) && r.state !== 'canceled')
  const shown = [...(data?.requests.filter(isOpen) ?? []), ...(last ? [last] : [])]
  return (
    <section className="card">
      <div className="card-head">
        <h2>보안 예외</h2>
        {data && data.items.length > 0 && (
          <button className="primary" onClick={() => setIsAsking(true)}>
            보안 예외 신청
          </button>
        )}
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && shown.length === 0 && <p className="muted">신청 없음</p>}
      {shown.map((r) => (
        <Request key={r.id} request={r} onChange={loaded.retry} />
      ))}
      {isAsking && data && (
        <AskDialog
          items={data.items}
          onClose={() => {
            setIsAsking(false)
            loaded.retry()
          }}
        />
      )}
    </section>
  )
}

function Request({ request: r, onChange }: { request: MySecurityException; onChange: () => void }) {
  const { isSending, error, send } = useSend()
  return (
    <div className="my-request">
      <div>
        <h3>{titleOf(r)}</h3>
        <p className="muted small">{timeLabel(r.stopped_at ?? r.closed_at ?? r.created_at)}</p>
        <p>{r.state === 'rejected' ? r.comment : r.reason}</p>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
      </div>
      {r.state === 'pending' && (
        // 그사이 처리됐어도 새 상태를 보여 준다
        <button disabled={isSending} onClick={() => void send(() => consoleApi.cancelSecurityException(r.id).finally(onChange))}>
          신청 취소
        </button>
      )}
    </div>
  )
}

function AskDialog({ items, onClose }: { items: Data['items']; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [item, setItem] = useState('')
  const [days, setDays] = useState(DAYS[0])
  const [reason, setReason] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      await consoleApi.sendSecurityException(Number(item), days, reason.trim())
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="ask-exception-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="ask-exception-title">보안 예외 신청</h2>
        <label>
          검사 대상
          <select autoFocus required value={item} onChange={(event) => setItem(event.target.value)}>
            <option value="">선택</option>
            {items.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <span className="small muted">주민등록번호, 카드번호, 비밀번호 등은 신청 불가</span>
        </label>
        <label>
          기간
          <select value={days} onChange={(event) => setDays(Number(event.target.value))}>
            {DAYS.map((n) => (
              <option key={n} value={n}>
                {daysLabel(n)}
              </option>
            ))}
          </select>
        </label>
        <label>
          사유
          <textarea required maxLength={500} rows={3} placeholder="예: 직원 주소록 정리" value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary" disabled={isSending || !item || !reason.trim()}>
            신청
          </button>
        </div>
      </form>
    </dialog>
  )
}
