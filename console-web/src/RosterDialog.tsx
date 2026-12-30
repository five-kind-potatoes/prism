import { Download, FileUp } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { consoleApi, type RosterResult, type RosterRow } from './consoleApi'
import { useSend } from './KeyPage'
import { parseRoster, readRosterFile, ROSTER_FORM } from './rosterFile'

const LABELS: Record<RosterResult['status'], string> = { error: '확인 필요', new: '신규', changed: '변경', same: '변경 없음' }
const STATUSES = Object.keys(LABELS) as RosterResult['status'][]

/** 엑셀 명단으로 직원을 한 번에 등록한다. 어떻게 바뀌는지 먼저 보여주고, 확인을 받은 다음 올린다 */
export function RosterDialog({ hasPasswords, onClose }: { hasPasswords: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [fileName, setFileName] = useState('')
  const [rows, setRows] = useState<RosterRow[]>([])
  const [results, setResults] = useState<RosterResult[] | null>(null)
  const [isDone, setIsDone] = useState(false)
  const [isOver, setIsOver] = useState(false)
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  const count = (status: RosterResult['status']) => results?.filter((result) => result.status === status).length ?? 0
  const changes = count('new') + count('changed')
  function check(file: File) {
    setFileName(file.name)
    void send(async () => {
      const read = parseRoster(await readRosterFile(file))
      setResults(await consoleApi.previewRoster(read))
      setRows(read)
    })
  }
  const upload = () =>
    void send(async () => {
      setResults(await consoleApi.importRoster(rows))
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
      aria-labelledby="roster-title"
    >
      <div className="dialog-body">
        <h2 id="roster-title">{isDone ? '명단 등록 완료' : results ? '변경 내용 확인' : '직원 명단 올리기'}</h2>
        {results ? (
          <>
            <p className="muted">
              {fileName}: {STATUSES.filter((status) => count(status) > 0)
                .map((status) => `${LABELS[status]} ${count(status)}명`)
                .join(', ')}
            </p>
            {!isDone && count('error') > 0 && <p className="notice warn">오류 수정 후 다시 선택 필요.</p>}
            {isDone && hasPasswords && count('new') > 0 && <p className="notice warn">신규 직원 비밀번호 미발급.</p>}
            <ul className="rows roster-rows">
              {STATUSES.filter((status) => status !== 'same').flatMap((status) =>
                results.map((result, index) =>
                  result.status !== status ? null : (
                    <li key={index} className="row provider-row">
                      <span>
                        <b>{result.name || '이름 없음'}</b> <span className="small muted">{result.employee_no || '사번 없음'}</span>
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
            <p className="muted">필수 항목: 사번, 이름</p>
            <p className="roster-form">
              <a href={ROSTER_FORM} download="직원명단_서식.csv">
                <Download size={16} aria-hidden /> CSV 서식 다운로드
              </a>
              <span className="small muted">0으로 시작하는 사번은 셀 서식 "텍스트" 지정 필요.</span>
            </p>
            <label className={isOver ? 'file-drop dragging' : 'file-drop'}>
              <FileUp size={24} aria-hidden />
              <b>{fileName || '파일을 끌어다 놓거나 눌러서 선택'}</b>
              <span className="small muted">{isSending ? '확인 중' : fileName ? '다른 파일로 바꾸기' : 'CSV'}</span>
              <input
                type="file"
                accept=".csv,.tsv,.txt"
                aria-label="CSV 파일 선택"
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
              <button type="button" disabled={isSending} onClick={() => (setResults(null), setFileName(''), setError(''))}>
                다른 파일 선택
              </button>
              <button type="button" className="primary" disabled={isSending || count('error') > 0 || changes === 0} onClick={upload}>
                {changes === 0 && count('error') === 0 ? '변경 사항 없음' : `${changes}명 등록`}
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
