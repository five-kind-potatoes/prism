import { FileUp } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { ImportResult } from './consoleApi'
import { useSend } from './KeyPage'

const LABELS: Record<ImportResult['status'], string> = { error: '확인 필요', missing: '파일에 없음', new: '신규', changed: '변경', same: '변경 없음' }
const STATUSES = Object.keys(LABELS) as ImportResult['status'][]

type Props<Row, Result extends ImportResult> = {
  title: string
  doneTitle: string
  unit: '명' | '개'
  /** 올리는 단추에 적을 말 */
  action: string
  /** 고를 수 있는 파일의 확장자와, 화면에 적을 이름 */
  accept: string
  fileKind: string
  read: (file: File) => Promise<Row[]>
  preview: (rows: Row[]) => Promise<Result[]>
  upload: (rows: Row[], gone: number[], confirmed: number[]) => Promise<Result[]>
  /** 전에 받았는데 파일에서 빠진 것을 어떻게 처리할지. 관리자가 골라야 처리한다 */
  gone?: { ask: (missing: Result[]) => string; note: string }
  /** 하나씩 확인해야 올릴 수 있는 줄. 확인할 것이 없는 줄이면 ask가 빈 글을 준다 */
  confirm?: { ask: (result: Result) => string; note: string }
  /** 이름 옆에 작게 적을 말 */
  sub?: (result: Result) => string
  /** 결과 위에 적을 안내 */
  note?: (results: Result[], isDone: boolean) => ReactNode
  /** 파일을 고르기 전에 보여줄 설명과 서식 */
  children: ReactNode
  onClose: () => void
}
/** 파일로 여러 개를 한 번에 등록한다. 어떻게 바뀌는지 먼저 보여주고, 확인을 받은 다음 올린다 */
export function ImportDialog<Row, Result extends ImportResult>({ title, doneTitle, unit, action, accept, fileKind, read, preview, upload, gone, confirm, sub, note, children, onClose }: Props<Row, Result>) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [fileName, setFileName] = useState('')
  const [rows, setRows] = useState<Row[]>([])
  const [results, setResults] = useState<Result[] | null>(null)
  const [isDone, setIsDone] = useState(false)
  const [isOver, setIsOver] = useState(false)
  const [isGone, setIsGone] = useState(false)
  const [isSure, setIsSure] = useState(false)
  const [confirmed, setConfirmed] = useState<number[]>([])
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  const count = (status: ImportResult['status']) => results?.filter((result) => result.status === status).length ?? 0
  const missing = count('missing')
  // 일부만 든 파일을 잘못 올리면 많은 사람이 한꺼번에 막히므로 한 번 더 묻는다
  const isMany = missing * 10 > missing + count('same') + count('changed')
  const changes = count('new') + count('changed') + (isGone ? missing : 0)
  const asked = (results ?? []).flatMap((result) => {
    const text = confirm?.ask(result)
    return text && result.id ? [{ id: result.id, text }] : []
  })
  const isAsking = (isGone && isMany && !isSure) || asked.some(({ id }) => !confirmed.includes(id))
  function check(file: File) {
    setFileName(file.name)
    void send(async () => {
      const found = await read(file)
      setResults(await preview(found))
      setRows(found)
    })
  }
  const save = () =>
    void send(async () => {
      setResults(await upload(rows, isGone ? (results ?? []).flatMap(({ status, id }) => (status === 'missing' && id ? [id] : [])) : [], confirmed))
      setIsDone(true)
    })
  return (
    <dialog
      ref={dialog}
      className="roster-dialog"
      onClose={onClose}
      onKeyDown={(event) => isSending && event.key === 'Escape' && event.preventDefault()}
      // 칸을 벗어나 놓아도 브라우저가 파일을 열어 화면이 바뀌지 않게 팝업 전체에서 받는다
      onDragOver={(event) => {
        event.preventDefault()
        setIsOver(true)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setIsOver(false)
      }}
      onDrop={(event) => {
        event.preventDefault()
        setIsOver(false)
        const file = event.dataTransfer.files[0]
        if (file && !results && !isSending) check(file)
      }}
      aria-labelledby="import-title"
    >
      <div className="dialog-body">
        <h2 id="import-title">{isDone ? doneTitle : results ? '변경 내용 확인' : title}</h2>
        {results ? (
          <>
            <p className="muted">
              {fileName}: {STATUSES.filter((status) => count(status) > 0)
                .map((status) => `${LABELS[status]} ${count(status)}${unit}`)
                .join(', ')}
            </p>
            {!isDone && count('error') > 0 && <p className="notice warn">오류 수정 후 다시 선택 필요.</p>}
            {note?.(results, isDone)}
            {confirm && !isDone && asked.length > 0 && (
              <div className="notice warn import-ask">
                <span>{confirm.note}</span>
                <div className="import-ask-rows">
                  {asked.map(({ id, text }) => (
                    <label key={id} className="check">
                      <input type="checkbox" checked={confirmed.includes(id)} onChange={(event) => setConfirmed(event.target.checked ? [...confirmed, id] : confirmed.filter((other) => other !== id))} />
                      {text}
                    </label>
                  ))}
                </div>
              </div>
            )}
            {gone && !isDone && missing > 0 && (
              <div className="notice warn import-ask">
                <label className="check">
                  <input type="checkbox" checked={isGone} onChange={(event) => (setIsGone(event.target.checked), setIsSure(false))} />
                  {gone.ask(results.filter(({ status }) => status === 'missing'))}
                </label>
                <span className="small">{gone.note}</span>
                {isGone && isMany && (
                  <label className="check">
                    <input type="checkbox" checked={isSure} onChange={(event) => setIsSure(event.target.checked)} />
                    빠진 수가 전체의 10%를 넘어요. 일부만 든 파일이 아닌지 확인했어요
                  </label>
                )}
              </div>
            )}
            <ul className="rows roster-rows">
              {STATUSES.filter((status) => status !== 'same').flatMap((status) =>
                results.map((result, index) =>
                  result.status !== status ? null : (
                    <li key={index} className="row provider-row">
                      <span>
                        <b>{result.name || '이름 없음'}</b> {sub && <span className="small muted">{sub(result)}</span>}
                        {result.message && <span className="small muted policy-note">{result.message}</span>}
                      </span>
                      <span className={status === 'error' ? 'tag danger' : 'tag'}>{LABELS[status]}</span>
                    </li>
                  ),
                ),
              )}
            </ul>
          </>
        ) : (
          <>
            {children}
            <label className={isOver ? 'file-drop dragging' : 'file-drop'}>
              <FileUp size={24} aria-hidden />
              <b>{fileName || '파일을 끌어다 놓거나 눌러서 선택'}</b>
              <span className="small muted">{isSending ? '확인 중' : fileName ? '다른 파일로 바꾸기' : fileKind}</span>
              <input
                type="file"
                accept={accept}
                aria-label={`${fileKind} 파일 선택`}
                disabled={isSending}
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = '' // 고친 뒤 같은 파일을 다시 고를 수 있게 한다
                  if (file) check(file)
                }}
              />
            </label>
          </>
        )}
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          {isDone ? (
            <button type="button" className="primary" onClick={() => dialog.current?.close()}>
              닫기
            </button>
          ) : results ? (
            <>
              <button type="button" disabled={isSending} onClick={() => (setResults(null), setFileName(''), setError(''), setIsGone(false), setIsSure(false), setConfirmed([]))}>
                다른 파일 선택
              </button>
              <button type="button" className="primary" disabled={isSending || count('error') > 0 || changes === 0 || isAsking} onClick={save}>
                {changes === 0 && count('error') === 0 ? '변경 사항 없음' : `${changes}${unit} ${action}`}
              </button>
            </>
          ) : (
            <button type="button" disabled={isSending} onClick={() => dialog.current?.close()}>
              취소
            </button>
          )}
        </div>
      </div>
    </dialog>
  )
}
