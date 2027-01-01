import { Search } from 'lucide-react'
import { type ReactNode, useCallback, useState } from 'react'
import { PeriodPicker } from './PeriodPicker'

type Period = { start: string; end: string }

/** 한 줄의 높이와 표의 머리·쪽 번호 자리. style.css의 .action-list와 같아야 한다 */
const ROW = 52
const REST = 104

/** 스크롤 없이 들어가는 줄 수. 휴대폰에서는 한 줄이 길어 10건씩 본다 */
export function useRowsThatFit() {
  const [count, setCount] = useState(10)
  const ref = useCallback((list: HTMLDivElement) => {
    const measure = () => setCount(matchMedia('(max-width: 760px)').matches ? 10 : Math.max(1, Math.floor((list.clientHeight - REST) / ROW)))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    return () => observer.disconnect()
  }, [])
  return [count, ref] as const
}

/** 기록 화면의 조회 줄. 검색, 드롭다운(children), 기간 순서다 */
export function RecordFilters({ name, hint, query, onQuery, period, onPeriod, children }: { name: string; /** 무엇으로 찾는지 */ hint: string; query: string; onQuery: (query: string) => void; period: Period; onPeriod: (period: Period) => void; children: ReactNode }) {
  return (
    <div className="action-filters" role="search">
      <div className="action-search">
        <Search size={16} aria-hidden />
        <input type="search" aria-label={`${name} 검색`} placeholder={hint} value={query} onChange={(event) => onQuery(event.target.value)} />
      </div>
      {children}
      <PeriodPicker value={period} onPick={onPeriod} />
    </div>
  )
}

/** 건수를 함께 보이는 드롭다운. 고르지 않으면 빈 글자다 */
export function Choice({ name, value, options, onPick }: { name: string; value: string; options: { name: string; count: number }[]; onPick: (value: string) => void }) {
  const total = options.reduce((sum, { count }) => sum + count, 0)
  return (
    <select aria-label={name} value={value} onChange={(event) => onPick(event.target.value)}>
      <option value="">
        전체 {name} ({total.toLocaleString('ko-KR')})
      </option>
      {options.map((option) => (
        <option key={option.name} value={option.name}>
          {option.name} ({option.count.toLocaleString('ko-KR')})
        </option>
      ))}
      {value && !options.some((option) => option.name === value) && <option value={value}>{value} (0)</option>}
    </select>
  )
}
