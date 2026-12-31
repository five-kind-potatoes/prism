import { type FormEvent, useEffect, useRef, useState } from 'react'
import { type ApprovalRow, KIND_NAME, KindTag, nameOf } from './ApprovalTable'

/** 고른 신청을 종류별로 보여 주고 확인받은 뒤 하나씩 승인한다. 안 된 것이 있어도 나머지는 계속한다 */
export function BulkApproval({ rows, onClose, onCancel }: { rows: ApprovalRow[]; onClose: () => void; onCancel: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [done, setDone] = useState<number | null>(null) // 처리한 건수. 시작하기 전에는 null
  const [failed, setFailed] = useState<{ row: ApprovalRow; why: string }[]>([])
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const isSending = done !== null && done < rows.length
  const isDone = done === rows.length
  const warned = rows.filter(({ bulk }) => bulk?.warning)

  async function save(event: FormEvent) {
    event.preventDefault()
    if (done !== null) return
    setDone(0)
    let failures = 0
    for (const [i, row] of rows.entries()) {
      try {
        await row.bulk!.approve()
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
                <KindTag kind={row.kind} />
                <span>
                  <b>{row.name}</b> {nameOf(row)}
                  <span className="small over">{why}</span>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <>
            {warned.length > 0 && <p className="notice danger">승인 즉시 사용 중단 {warned.length}건</p>}
            {(['exception', 'budget'] as const).map((kind) => {
              // 꼭 봐야 할 것부터 보인다
              const items = rows.filter((r) => r.kind === kind).sort((a, b) => Number(!!b.bulk?.warning) - Number(!!a.bulk?.warning))
              return (
                items.length > 0 && (
                  <section key={kind}>
                    <h3>
                      <KindTag kind={kind} /> {items.length}건
                    </h3>
                    <ul className="bulk-list" aria-label={KIND_NAME[kind]}>
                      {items.map((row) => (
                        <li key={row.key}>
                          <span>
                            <b>{row.name}</b> <span className="small muted">{row.team}</span> {nameOf(row)}
                            <span className="small muted">
                              {row.title && `${row.about} · `}
                              {row.bulk!.note}
                              {row.bulk!.warning && <b className="over"> · {row.bulk!.warning}</b>}
                            </span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </section>
                )
              )
            })}
          </>
        )}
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
