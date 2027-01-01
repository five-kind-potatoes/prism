import { type FormEvent, useEffect, useRef, useState } from 'react'
import { type ApprovalRow, KindTag, nameOf } from './ApprovalTable'
import { firstSendsTo, SendsToFields } from './SendsToFields'

/** 고른 신청을 보여 주고 확인받은 뒤 하나씩 승인한다. 안 된 것이 있어도 나머지는 계속한다 */
export function BulkApproval({ rows, hasKinds, onClose, onCancel }: { rows: ApprovalRow[]; hasKinds: boolean; onClose: () => void; onCancel: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [done, setDone] = useState<number | null>(null) // 처리한 건수. 시작하기 전에는 null
  const [failed, setFailed] = useState<{ row: ApprovalRow; why: string }[]>([])
  const hasInternalAI = rows[0]?.bulk?.hasInternalAI // 회사에 하나뿐인 값이라 모든 줄이 같다
  const [sendsTo, setSendsTo] = useState(firstSendsTo(hasInternalAI ?? true))
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const isSending = done !== null && done < rows.length
  const isDone = done === rows.length

  async function save(event: FormEvent) {
    event.preventDefault()
    if (done !== null) return
    setDone(0)
    let failures = 0
    for (const [i, row] of rows.entries()) {
      try {
        await row.bulk!.approve(sendsTo)
      } catch (reason) {
        failures += 1
        setFailed((before) => [...before, { row, why: (reason as Error).message }])
      }
      setDone(i + 1)
    }
    if (failures === 0) dialog.current?.close()
  }
  return (
    <dialog
      ref={dialog}
      className="approval-dialog"
      onClose={() => (done === null ? onCancel() : onClose())}
      onKeyDown={(event) => isSending && event.key === 'Escape' && event.preventDefault()}
      aria-labelledby="bulk-title"
    >
      <form onSubmit={(event) => void save(event)}>
        <h2 id="bulk-title">{isDone ? `승인 ${rows.length - failed.length}건 · 실패 ${failed.length}건` : `일괄 승인 ${rows.length}건`}</h2>
        {isDone ? (
          <ul className="bulk-list" role="alert">
            {failed.map(({ row, why }) => (
              <li key={row.key}>
                <span>
                  <b>{row.name}</b> {nameOf(row)}
                  <span className="small over">{why}</span>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <ul className="bulk-list">
            {rows.map((row) => (
              <li key={row.key}>
                <span>
                  {hasKinds && <KindTag kind={row.kind} />} <b>{row.name}</b> <span className="small muted">{row.team}</span> {nameOf(row)}
                  <span className="small muted">
                    {row.title && `${row.about} · `}
                    {row.bulk!.note}
                    {row.bulk!.warning && <b className="over"> · {row.bulk!.warning}</b>}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
        {done === null && hasInternalAI !== undefined && <SendsToFields value={sendsTo} hasInternalAI={hasInternalAI} onChange={setSendsTo} />}
        <div className="actions">
          {isDone ? (
            <button type="button" className="primary" onClick={() => dialog.current?.close()}>
              확인
            </button>
          ) : (
            <>
              <button type="button" disabled={isSending} onClick={() => dialog.current?.close()}>
                취소
              </button>
              <button type="submit" className="primary" disabled={isSending}>
                {isSending ? `${done} / ${rows.length} 처리 중` : `${rows.length}건 승인`}
              </button>
            </>
          )}
        </div>
      </form>
    </dialog>
  )
}
