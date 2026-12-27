import { type FormEvent, useEffect, useRef, useState } from 'react'
import { ApiError } from './api'
import { monthLabel, nextMonths } from './format'

export type Edit = {
  title: string
  description?: string
  amount: number | null
  hasStartMonth?: boolean // 조직 월 한도만 시작 달을 고른다
  isReset?: boolean // 개인 한도를 지울 때는 금액을 받지 않는다
  save: (amount: number, startMonth: string, isConfirmed: boolean) => Promise<unknown>
}

export function LimitDialog({ edit, onClose, onSaved }: { edit: Edit; onClose: () => void; onSaved: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const months = nextMonths()
  const [amount, setAmount] = useState(edit.amount === null ? '' : String(edit.amount))
  const [month, setMonth] = useState(months[0])
  const [error, setError] = useState<ApiError | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  // 이미 쓴 금액보다 낮추면 서버가 한 번 더 물어보라고 답한다
  const needsConfirm = error?.code === 'confirmation_required'

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  async function submit(event: FormEvent) {
    event.preventDefault()
    setIsSaving(true)
    try {
      await edit.save(Number(amount), month, needsConfirm)
      onSaved()
    } catch (reason) {
      setError(reason instanceof ApiError ? reason : new ApiError('unknown', '저장하지 못했습니다.'))
      setIsSaving(false)
    }
  }

  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="dialog-title">
      <form onSubmit={submit}>
        <h2 id="dialog-title">{edit.title}</h2>
        {edit.description && <p className="muted">{edit.description}</p>}
        {!edit.isReset && (
          <label>
            월 한도 (원)
            <input
              autoFocus
              required
              inputMode="numeric"
              placeholder="예: 500,000"
              value={amount && Number(amount).toLocaleString('ko-KR')}
              onChange={(event) => {
                setAmount(event.target.value.replace(/\D/g, '').slice(0, 10))
                setError(null) // 금액을 바꾸면 처음부터 다시 확인한다
              }}
            />
          </label>
        )}
        {edit.hasStartMonth && (
          <label>
            적용 시작 달
            <select
              value={month}
              onChange={(event) => {
                setMonth(event.target.value)
                setError(null)
              }}
            >
              {months.map((value, index) => (
                <option key={value} value={value}>
                  {monthLabel(value)}
                  {index === 0 && ' (이번 달)'}
                </option>
              ))}
            </select>
          </label>
        )}
        {error && (
          <p role="alert" className={needsConfirm ? 'notice warn' : 'notice danger'}>
            {error.message}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary" disabled={isSaving}>
            {needsConfirm ? '그래도 저장' : edit.isReset ? '되돌리기' : '저장'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
