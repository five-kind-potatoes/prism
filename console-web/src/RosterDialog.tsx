import { FileUp } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { consoleApi, type RosterResult, type RosterRow } from './consoleApi'
import { useSend } from './KeyPage'
import { parseRoster, readRosterFile } from './rosterFile'

const LABELS: Record<RosterResult['status'], string> = { error: '확인 필요', new: '새로 등록', changed: '바뀜', same: '그대로' }
const STATUSES = Object.keys(LABELS) as RosterResult['status'][]

/** 엑셀 명단으로 직원을 한 번에 등록한다. 어떻게 바뀌는지 먼저 보여주고, 확인을 받은 다음 올린다 */
export function RosterDialog({ hasPasswords, onClose }: { hasPasswords: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [text, setText] = useState('')
  const [rows, setRows] = useState<RosterRow[]>([])
  const [results, setResults] = useState<RosterResult[] | null>(null)
  const [isDone, setIsDone] = useState(false)
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  const count = (status: RosterResult['status']) => results?.filter((result) => result.status === status).length ?? 0
  const changes = count('new') + count('changed')
  function check(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      const read = parseRoster(text)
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
      <form onSubmit={check}>
        <h2 id="roster-title">{isDone ? '명단을 올렸어요' : results ? '이렇게 바뀌어요' : '직원 명단 올리기'}</h2>
        {results ? (
          <>
            <p className="muted">
              {STATUSES.filter((status) => count(status) > 0)
                .map((status) => `${LABELS[status]} ${count(status)}명`)
                .join(', ')}
            </p>
            {!isDone && count('error') > 0 && <p className="notice warn">한 줄이라도 틀리면 올리지 않아요. 아래 줄을 고친 다음 다시 확인해 주세요.</p>}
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
            <p className="muted">엑셀에서 표를 복사해 붙여 넣거나 CSV 파일을 고르세요. 첫 줄에는 칸 이름이 있어야 하고, 사번과 이름은 꼭 필요해요.</p>
            <label>
              직원 명단
              <textarea autoFocus rows={8} value={text} placeholder={'사번\t이름\t이메일\t팀\t직위\nemp-101\t홍길동\thong@company.com\t마케팅팀\t팀원'} spellCheck={false} onChange={(event) => (setText(event.target.value), setError(''))} />
              <span className="small muted">이미 있는 직원은 사번으로 찾아 바뀐 값만 고쳐요. 명단에 없는 직원과 비워 둔 칸은 그대로 둬요.</span>
            </label>
            <label className="roster-file">
              <FileUp size={16} aria-hidden /> CSV 파일 고르기
              <input
                type="file"
                accept=".csv,.tsv,.txt"
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = '' // 고친 뒤 같은 파일을 다시 고를 수 있게 한다
                  if (file) void send(async () => setText(await readRosterFile(file)))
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
              <button type="button" disabled={isSending} onClick={() => (setResults(null), setError(''))}>
                명단 고치기
              </button>
              <button type="button" className="primary" disabled={isSending || count('error') > 0 || changes === 0} onClick={upload}>
                {changes === 0 && count('error') === 0 ? '바뀐 직원이 없어요' : `${changes}명 올리기`}
              </button>
            </>
          ) : (
            <>
              <button type="button" disabled={isSending} onClick={() => dialog.current?.close()}>
                취소
              </button>
              <button type="submit" className="primary" disabled={isSending || !text.trim()}>
                확인하기
              </button>
            </>
          )}
        </div>
      </form>
    </dialog>
  )
}
