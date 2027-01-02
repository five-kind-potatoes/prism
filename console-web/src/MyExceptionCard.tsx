import { Plus, X } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { isSolo, PathDialog, PathSummary, pathBody, pathProblem, pendingStep, type PathStep, stepOf } from './approvalPath'
import { consoleApi, type MySecurityException } from './consoleApi'
import { ExceptionDetail } from './ExceptionDetail'
import { ExceptionItemPicker } from './ExceptionItemPicker'
import { addDays, dayLabel, today } from './format'
import { useSend } from './KeyPage'
import { PeriodFields } from './SecurityExceptionPage'

export type ExceptionData = Awaited<ReturnType<typeof consoleApi.mySecurityExceptions>>

export const isExceptionOpen = ({ state }: MySecurityException) => state === 'pending' || state === 'review' || state === 'scheduled' || state === 'active'

export function stateOf(r: MySecurityException): string {
  if (r.state === 'pending') return `${pendingStep(r.steps)?.kind ?? '결재'} 대기`
  if (r.state === 'review') return '관리자 승인 대기'
  if (r.state === 'scheduled') return `승인 · ${dayLabel(r.since!)}부터`
  if (r.state === 'active') return `승인 · ${dayLabel(r.through!)}까지`
  return r.state === 'rejected' ? '반려' : '승인 · 종료'
}

/** 전자결재의 내 신청에 보이는 보안 예외 한 건 */
export function MyExceptionCard({ request: r, myName, onChange }: { request: MySecurityException; myName: string; onChange: () => void }) {
  const { isSending, error, send } = useSend()
  return (
    <>
      <ExceptionDetail request={r} drafter={myName} />
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {r.status === 'pending' && (
        <div className="paper-actions">
          {/* 그사이 처리됐어도 새 상태를 보여 준다 */}
          <button disabled={isSending} onClick={() => void send(() => consoleApi.cancelSecurityException(r.id).finally(onChange))}>
            신청 취소
          </button>
        </div>
      )}
    </>
  )
}

/** 막히거나 가려지는 정보를 며칠만 쓰게 해 달라고, 직접 정한 결재자에게 신청하는 창 */
export function ExceptionDialog({ data, hasPath, onClose }: { data: ExceptionData; /** 전사 정책에서 결재경로를 거치게 했는지 */ hasPath: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [picked, setPicked] = useState<number[]>([])
  const [period, setPeriod] = useState({ start: today(), end: addDays(today(), 6) })
  const [path, setPath] = useState<PathStep[]>(data.suggested ? [stepOf(data.suggested, '결재')] : [])
  const [title, setTitle] = useState('')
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
    if (hasPath && isSolo(path, data.me) && !isConfirming) return setIsConfirming(true)
    void send(async () => {
      await consoleApi.sendSecurityException({
        item_ids: picked,
        path: hasPath ? pathBody(path) : [],
        start_on: period.start,
        end_on: period.end,
        title: title.trim(),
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
          <label>
            제목
            <input autoFocus required maxLength={100} value={title} onChange={(event) => setTitle(event.target.value)} />
          </label>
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
            <textarea required maxLength={500} rows={2} value={reason} onChange={(event) => setReason(event.target.value)} />
          </label>
          {hasPath && (
            <fieldset>
              <legend>결재경로</legend>
              <PathSummary me={data.me} path={path} />
              {pathProblem(path) && <p className="small over">{pathProblem(path)}</p>}
              <button type="button" className="path-open" onClick={() => setIsRouting(true)}>
                <Plus size={16} aria-hidden /> 결재경로 지정
              </button>
            </fieldset>
          )}
          {error && (
            <p role="alert" className="notice danger">
              {error}
            </p>
          )}
          {isConfirming && (
            <p role="alert" className="notice warn">
              1인 결재로 신청하시겠습니까?
            </p>
          )}
          <div className="actions">
            <button type="button" onClick={() => (isConfirming ? setIsConfirming(false) : dialog.current?.close())}>
              {isConfirming ? '아니요' : '취소'}
            </button>
            <button type="submit" className="primary" disabled={isSending || picked.length === 0 || !title.trim() || !reason.trim() || (hasPath && pathProblem(path) !== '')}>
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
