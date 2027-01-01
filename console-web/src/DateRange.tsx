import { useEffect, useState } from 'react'
import { addDays, today } from './format'

/** 서버가 한 번에 세는 가장 긴 기간(stats.py의 MAX_DAYS) */
const MAX_DAYS = 92
export type Range = { start: string; end: string }

/** 고른 날짜로 셀 수 없으면 그 이유. 셀 수 있으면 비어 있다 */
function wrongRange({ start, end }: Range): string {
  if (!start || !end) return '시작일과 종료일 입력 필요'
  if (start > end) return '종료일은 시작일 이후로 선택 필요'
  if (end > today()) return '오늘까지만 선택 가능'
  return addDays(start, MAX_DAYS) <= end ? `최대 ${MAX_DAYS}일까지 선택 가능` : ''
}

/** 시작일과 종료일 칸. 날짜를 고치는 동안에는 알리지 않고, 셀 수 있는 기간이 되면 onPick을 부른다 */
export function DateRange({ start, end, onPick }: Range & { onPick: (range: Range) => void }) {
  const [draft, setDraft] = useState({ start, end })
  useEffect(() => setDraft({ start, end }), [start, end])
  const error = wrongRange(draft)
  function pick(next: Range) {
    setDraft(next)
    if (!wrongRange(next)) onPick(next)
  }
  return (
    <div className="date-range" role="group" aria-label="기간 직접 선택">
      <input type="date" aria-label="시작일" aria-invalid={error !== ''} max={draft.end || today()} value={draft.start} onChange={(event) => pick({ ...draft, start: event.target.value })} />
      <span aria-hidden>~</span>
      <input type="date" aria-label="종료일" aria-invalid={error !== ''} min={draft.start} max={today()} value={draft.end} onChange={(event) => pick({ ...draft, end: event.target.value })} />
      {error && (
        <span role="alert" className="small over">
          {error}
        </span>
      )}
    </div>
  )
}
