import { type FormEvent, useEffect, useRef, useState } from 'react'
import { isSolo, PathEditor, PathProgress, pathProblem, type PathStep, stepOf } from './approvalPath'
import { consoleApi, type MySecurityException } from './consoleApi'
import { addDays, dayLabel, timeLabel, today } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { itemNames, PeriodFields, periodLabel } from './SecurityExceptionPage'

type Data = Awaited<ReturnType<typeof consoleApi.mySecurityExceptions>>

const isOpen = ({ state }: MySecurityException) => state === 'pending' || state === 'scheduled' || state === 'active'

function stateOf(r: MySecurityException): string {
  if (r.state === 'pending') return `${r.steps.find(({ status }) => status === 'pending')?.name ?? ''} 처리 대기`
  if (r.state === 'scheduled') return `${dayLabel(r.since!)}부터 허용`
  if (r.state === 'active') return `${dayLabel(r.through!)}까지 허용`
  return r.state === 'rejected' ? '반려' : '종료'
}

/** 내 페이지의 보안 예외 신청. 막히거나 가려지는 정보를 며칠만 쓰게 해 달라고, 직접 정한 결재자에게 신청한다 */
export function MyExceptionCard({ myName }: { myName: string }) {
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
        <Request key={r.id} request={r} myName={myName} onChange={loaded.retry} />
      ))}
      {isAsking && data && (
        <AskDialog
          data={data}
          onClose={() => {
            setIsAsking(false)
            loaded.retry()
          }}
        />
      )}
    </section>
  )
}

function Request({ request: r, myName, onChange }: { request: MySecurityException; myName: string; onChange: () => void }) {
  const { isSending, error, send } = useSend()
  return (
    <div className="my-request">
      <div>
        <h3>
          {itemNames(r)} · {stateOf(r)}{r.is_solo && ' · 1인 결재'}
        </h3>
        <p className="muted small">
          {r.since ? `허용 ${periodLabel(r.since, r.through!)}` : `신청 ${periodLabel(r.start_on, r.end_on)}`}
          {r.stopped_at && ` · ${timeLabel(r.stopped_at)} 종료`}
        </p>
        <p>{r.reason}</p>
        <PathProgress drafter={myName} request={r} />
        {r.comment && <p>반려 사유: {r.comment}</p>}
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

function AskDialog({ data, onClose }: { data: Data; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [picked, setPicked] = useState<number[]>([])
  const [period, setPeriod] = useState({ start: today(), end: addDays(today(), 6) })
  const [path, setPath] = useState<PathStep[]>(data.suggested ? [stepOf(data.suggested, '결재')] : [])
  const [reason, setReason] = useState('')
  const [isConfirming, setIsConfirming] = useState(false) // 1인 결재인지 한 번 더 묻는 중
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    if (isSolo(path, data.me) && !isConfirming) return setIsConfirming(true)
    void send(async () => {
      await consoleApi.sendSecurityException({
        item_ids: picked,
        path: path.map(({ id, kind, absence }) => ({ account_id: id, kind, absence })),
        start_on: period.start,
        end_on: period.end,
        reason: reason.trim(),
      })
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} className="exception-dialog" onClose={onClose} aria-labelledby="ask-exception-title">
      <form
        onSubmit={save}
        onChange={() => {
          setError('')
          setIsConfirming(false)
        }}
      >
        <h2 id="ask-exception-title">보안 예외 신청</h2>
        <fieldset>
          <legend>
            검사 대상 {picked.length > 0 && <span className="muted">{picked.length}개 선택</span>}
          </legend>
          <div className="exception-items">
            {data.items.map(({ id, name }) => (
              <label key={id} className="check">
                <input type="checkbox" checked={picked.includes(id)} onChange={(event) => setPicked(event.target.checked ? [...picked, id] : picked.filter((other) => other !== id))} />
                {name}
              </label>
            ))}
          </div>
          <p className="small muted">주민등록번호, 카드번호, 비밀번호 등은 신청 불가</p>
        </fieldset>
        <PeriodFields period={period} onChange={setPeriod} />
        <label>
          사유
          <textarea required maxLength={500} rows={2} placeholder="예: 직원 주소록 정리" value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
        <PathEditor
          me={data.me}
          path={path}
          onChange={(next) => {
            setPath(next)
            setError('')
            setIsConfirming(false)
          }}
        />
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        {isConfirming && (
          <p role="alert" className="notice warn">
            1인 결재로 신청하시겠습니까? 다른 사람의 확인 없이 바로 허용됩니다.
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => (isConfirming ? setIsConfirming(false) : dialog.current?.close())}>
            {isConfirming ? '아니요' : '취소'}
          </button>
          <button type="submit" className="primary" disabled={isSending || picked.length === 0 || !reason.trim() || pathProblem(path) !== ''}>
            {isConfirming ? '1인 결재로 신청' : '신청'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
