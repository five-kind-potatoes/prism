import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { addDays, dayLabel, monthLabel, today } from './format'

/** 둘 다 비어 있으면 전체 기간이다. 예: 2027-01-01 */
export type Period = { start: string; end: string }

const WHOLE: Period = { start: '', end: '' }
const QUICK: [string, () => Period][] = [
  ['전체 기간', () => WHOLE],
  ['오늘', () => ({ start: today(), end: today() })],
  ['최근 7일', () => ({ start: addDays(today(), -6), end: today() })],
  ['최근 30일', () => ({ start: addDays(today(), -29), end: today() })],
  ['이번 달', () => ({ start: `${today().slice(0, 7)}-01`, end: today() })],
]
const isSame = (a: Period, b: Period) => a.start === b.start && a.end === b.end
const dots = (day: string) => day.replaceAll('-', '.')

function labelOf({ start, end }: Period): string {
  if (!start) return '전체 기간'
  return start === end ? dots(start) : `${dots(start)} ~ ${dots(end)}`
}

/** 예: 2027-01에서 -1이면 2026-12 */
function moveMonth(month: string, count: number): string {
  const [year, n] = month.split('-').map(Number)
  return new Date(Date.UTC(year, n - 1 + count, 1)).toISOString().slice(0, 7)
}

/** 달력에서 시작일과 종료일을 차례로 눌러 기간을 고른다 */
export function PeriodPicker({ value, onPick }: { value: Period; onPick: (period: Period) => void }) {
  const box = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const [isOpen, setOpen] = useState(false)
  const [month, setMonth] = useState('')
  const [first, setFirst] = useState('') // 시작일만 고른 상태
  useEffect(() => {
    if (!isOpen) return
    const closeOutside = (event: PointerEvent) => !box.current?.contains(event.target as Node) && setOpen(false)
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [isOpen])
  function toggle() {
    setMonth((value.end || today()).slice(0, 7))
    setFirst('')
    setOpen(!isOpen)
  }
  function finish(period: Period) {
    onPick(period)
    setOpen(false)
    button.current?.focus()
  }
  function pickDay(day: string) {
    if (!first) setFirst(day)
    else finish(day < first ? { start: day, end: first } : { start: first, end: day })
  }
  const shown = first ? { start: first, end: first } : value
  const blank = month && new Date(`${month}-01`).getUTCDay()
  const days = month ? Number(addDays(`${moveMonth(month, 1)}-01`, -1).slice(8)) : 0
  return (
    <div
      ref={box}
      className="period"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !isOpen) return
        setOpen(false)
        button.current?.focus()
      }}
      onBlur={(event) => event.relatedTarget && !event.currentTarget.contains(event.relatedTarget) && setOpen(false)}
    >
      <button ref={button} type="button" className="period-button" aria-expanded={isOpen} aria-label={`기간 ${labelOf(value)}`} onClick={toggle}>
        <CalendarDays size={16} aria-hidden />
        <span>{labelOf(value)}</span>
        <ChevronDown size={16} aria-hidden />
      </button>
      {isOpen && (
        <div className="period-panel" role="group" aria-label="기간 선택">
          <div className="period-quick">
            {QUICK.map(([name, period]) => (
              <button key={name} type="button" aria-pressed={!first && isSame(period(), value)} onClick={() => finish(period())}>
                {name}
              </button>
            ))}
          </div>
          <div className="period-month">
            <div className="row">
              <button type="button" className="icon" aria-label="이전 달" onClick={() => setMonth(moveMonth(month, -1))}>
                <ChevronLeft size={16} aria-hidden />
              </button>
              <b aria-live="polite">{monthLabel(month)}</b>
              <button type="button" className="icon" aria-label="다음 달" disabled={month >= today().slice(0, 7)} onClick={() => setMonth(moveMonth(month, 1))}>
                <ChevronRight size={16} aria-hidden />
              </button>
            </div>
            <div className="period-days">
              {[...'일월화수목금토'].map((name) => (
                <span key={name} className="small muted" aria-hidden>
                  {name}
                </span>
              ))}
              {Array.from({ length: days }, (_, n) => {
                const day = `${month}-${String(n + 1).padStart(2, '0')}`
                const isEdge = day === shown.start || day === shown.end
                const isBetween = shown.start < day && day < shown.end
                return (
                  <button
                    key={day}
                    type="button"
                    style={n === 0 ? { gridColumnStart: Number(blank) + 1 } : undefined}
                    className={[isEdge && 'edge', isBetween && 'between', day === today() && 'today'].filter(Boolean).join(' ')}
                    aria-label={dayLabel(day)}
                    aria-pressed={isEdge || isBetween}
                    disabled={day > today()}
                    onClick={() => pickDay(day)}
                  >
                    {n + 1}
                  </button>
                )
              })}
            </div>
            <p className="small muted">{first ? `${dots(first)}부터 · 종료일 선택` : '시작일 선택'}</p>
          </div>
        </div>
      )}
    </div>
  )
}
