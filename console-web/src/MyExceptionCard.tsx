import { Plus, X } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { isSolo, PathDialog, PathProgress, PathSummary, pathBody, pathProblem, type PathStep, stepOf } from './approvalPath'
import { consoleApi, type MySecurityException } from './consoleApi'
import { ExceptionItemPicker } from './ExceptionItemPicker'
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

/** 내 신청. 막히거나 가려지는 정보를 며칠만 쓰게 해 달라고, 직접 정한 결재자에게 신청한다 */
export function MyExceptionCard({ myName }: { myName: string }) {
  const loaded = useLoad(consoleApi.mySecurityExceptions)
  const [isAsking, setIsAsking] = useState(false)
  const { data } = loaded
  const open = data?.requests.filter(isOpen) ?? []
  const ended = data?.requests.filter((r) => !isOpen(r) && r.state !== 'canceled') ?? []
  return (
    <section className="card">
      <div className="card-head">
        <h2>내 신청</h2>
        {data && data.items.length > 0 && (
          <button className="primary" onClick={() => setIsAsking(true)}>
            보안 예외 신청
          </button>
        )}
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && open.length === 0 && <p className="muted">진행 중인 신청 없음</p>}
      {open.map((r) => (
        <Request key={r.id} request={r} myName={myName} onChange={loaded.retry} />
      ))}
      {ended.length > 0 && (
        <details>
          <summary>끝난 신청 {ended.length}건</summary>
          <div className="received-done">
            {ended.map((r) => (
              <Request key={r.id} request={r} myName={myName} onChange={loaded.retry} />
            ))}
          </div>
        </details>
      )}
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
          {itemNames(r)} · {stateOf(r)}
          {r.is_solo && ' · 1인 결재'}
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
  const [isRouting, setIsRouting] = useState(false)
  const [isPicking, setIsPicking] = useState(false)
  const [isConfirming, setIsConfirming] = useState(false) // 1인 결재인지 한 번 더 묻는 중
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function choose(items: number[]) {
    setPicked(items)
    setError('')
    setIsConfirming(false)
  }
  function save(event: FormEvent) {
    event.preventDefault()
    if (isSolo(path, data.me) && !isConfirming) return setIsConfirming(true)
    void send(async () => {
      await consoleApi.sendSecurityException({
        item_ids: picked,
        path: pathBody(path),
        start_on: period.start,
        end_on: period.end,
        reason: reason.trim(),
      })
      dialog.current?.close()
    })
  }
  return (
    <>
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
            <legend>검사 대상 {picked.length > 0 && <span className="muted">{picked.length}개 선택</span>}</legend>
            <div className="exception-picked">
              {data.items
                .filter(({ id }) => picked.includes(id))
                .map(({ id, name }) => (
                  <span key={id}>
                    {name}
                    <button type="button" className="icon" aria-label={`${name} 빼기`} title="빼기" onClick={() => choose(picked.filter((other) => other !== id))}>
                      <X size={14} aria-hidden />
                    </button>
                  </span>
                ))}
              <button type="button" onClick={() => setIsPicking(true)}>
                <Plus size={16} aria-hidden /> 검사 대상 추가
              </button>
            </div>
          </fieldset>
          <PeriodFields period={period} onChange={setPeriod} />
          <label>
            사유
            <textarea required maxLength={500} rows={2} placeholder="예: 직원 주소록 정리" value={reason} onChange={(event) => setReason(event.target.value)} />
          </label>
          <fieldset>
            <legend>결재경로</legend>
            <PathSummary me={data.me} path={path} />
            {pathProblem(path) && <p className="small over">{pathProblem(path)}</p>}
            <button type="button" className="path-open" onClick={() => setIsRouting(true)}>
              <Plus size={16} aria-hidden /> 결재경로 지정
            </button>
          </fieldset>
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
      {isRouting && (
        <PathDialog
          me={data.me}
          path={path}
          onPick={(next) => {
            setPath(next)
            setError('')
            setIsConfirming(false)
          }}
          onClose={() => setIsRouting(false)}
        />
      )}
      {isPicking && <ExceptionItemPicker items={data.items} rails={data.guardrails} picked={picked} onPick={choose} onClose={() => setIsPicking(false)} />}
    </>
  )
}
