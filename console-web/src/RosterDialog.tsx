import { Download, FileUp } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { consoleApi, type RosterResult, type RosterRow } from './consoleApi'
import { useSend } from './KeyPage'
import { parseRoster, readRosterFile, ROSTER_FORM } from './rosterFile'

const LABELS: Record<RosterResult['status'], string> = { error: '확인 필요', new: '새로 등록', changed: '바뀜', same: '그대로' }
const STATUSES = Object.keys(LABELS) as RosterResult['status'][]

/** 엑셀 명단으로 직원을 한 번에 등록한다. 어떻게 바뀌는지 먼저 보여주고, 확인을 받은 다음 올린다 */
export function RosterDialog({ hasPasswords, onClose }: { hasPasswords: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [fileName, setFileName] = useState('')
  const [rows, setRows] = useState<RosterRow[]>([])
  const [results, setResults] = useState<RosterResult[] | null>(null)
  const [isDone, setIsDone] = useState(false)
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
    <dialog ref={dialog} className="roster-dialog" onClose={onClose} onKeyDown={(event) => isSending && event.key === 'Escape' && event.preventDefault()} aria-labelledby="roster-title">
      <div className="roster-body">
        <h2 id="roster-title">{isDone ? '명단을 올렸어요' : results ? '이렇게 바뀌어요' : '직원 명단 올리기'}</h2>
        {results ? (
          <>
            <p className="muted">
              {fileName}: {STATUSES.filter((status) => count(status) > 0)
                .map((status) => `${LABELS[status]} ${count(status)}명`)
                .join(', ')}
            </p>
            {!isDone && count('error') > 0 && <p className="notice warn">한 줄이라도 틀리면 올리지 않아요. 파일에서 아래 줄을 고친 다음 다시 골라 주세요.</p>}
            {isDone && hasPasswords && count('new') > 0 && <p className="notice warn">새로 등록한 직원의 비밀번호는 만들지 않았어요. 필요한 직원만 사용자관리에서 만들어 주세요.</p>}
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
            <p className="muted">서식을 내려받아 직원을 채우고, CSV로 저장해서 올려 주세요. 사번과 이름은 꼭 필요해요.</p>
            <p className="roster-form">
              <a href={ROSTER_FORM} download="직원명단_서식.csv">
                <Download size={16} aria-hidden /> CSV 서식 다운로드
              </a>
              <span className="small muted">사번이 0으로 시작하면 엑셀에서 사번 칸을 "텍스트"로 바꾼 다음 적어 주세요. 그대로 적으면 앞의 0이 사라져요.</span>
            </p>
            <label className="roster-file">
              <FileUp size={16} aria-hidden /> CSV 파일 고르기
              <input
                type="file"
                accept=".csv,.tsv,.txt"
                disabled={isSending}
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = '' // 고친 뒤 같은 파일을 다시 고를 수 있게 한다
                  if (file) check(file)
                }}
              />
            </label>
            <p className="small muted">파일을 고르면 어떻게 바뀌는지 먼저 보여줘요. 이미 있는 직원은 사번으로 찾아 바뀐 값만 고치고, 명단에 없는 직원과 비워 둔 칸은 그대로 둬요.</p>
          </>
        )}
        {error && (
          <p role="alert" className="notice danger">
            {!results && fileName && `${fileName}: `}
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
              <button type="button" disabled={isSending} onClick={() => (setResults(null), setError(''))}>
                다른 파일 고르기
              </button>
              <button type="button" className="primary" disabled={isSending || count('error') > 0 || changes === 0} onClick={upload}>
                {changes === 0 && count('error') === 0 ? '바뀐 직원이 없어요' : `${changes}명 올리기`}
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
