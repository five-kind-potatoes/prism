import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { type FocusEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { addDays, dayLabel, monthLabel, today } from './format'

/** 비어 있는 쪽으로는 끝이 없다. 둘 다 비어 있으면 전체 기간이다. 예: 2027-01-01 */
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

/** 예: 2027-01에서 -1이면 2026-12 */
function moveMonth(month: string, count: number): string {
  const [year, n] = month.split('-').map(Number)
  return new Date(Date.UTC(year, n - 1 + count, 1)).toISOString().slice(0, 7)
}

/** 입력한 날짜를 읽는다. 틀리면 비어 있다. 예: 20261228, 2026.12.28, 2026-1-5, 12.28(가장 가까운 지난 날) */
function readDay(text: string): string {
  const found = text.trim().match(/^(?:(\d{4})(\d\d)(\d\d)|(?:(\d{4})\D+)?(\d{1,2})\D+(\d{1,2})\D*)$/)
  if (!found) return ''
  const [, y1, m1, d1, y2, m2, d2] = found
  const rest = `-${(m1 ?? m2).padStart(2, '0')}-${(d1 ?? d2).padStart(2, '0')}`
  const thisYear = Number(today().slice(0, 4))
  const day = `${y1 ?? y2 ?? (`${thisYear}${rest}` > today() ? thisYear - 1 : thisYear)}${rest}`
  const date = new Date(`${day}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day) ? day : '' // 2월 30일 같은 날을 거른다
}

const textOf = ({ start, end }: Period): Period => ({ start: dots(start), end: dots(end) })

/** 시작일과 종료일을 바로 입력하거나, 달력에서 차례로 눌러 기간을 고른다 */
export function PeriodPicker({ value, onPick, maxDays }: { value: Period; onPick: (period: Period) => void; /** 주면 시작일과 종료일이 모두 있어야 하고 이보다 길게 고를 수 없다 */ maxDays?: number }) {
  const box = useRef<HTMLDivElement>(null)
  const inputs = { start: useRef<HTMLInputElement>(null), end: useRef<HTMLInputElement>(null) }
  const [text, setText] = useState(textOf(value))
  const [active, setActive] = useState<keyof Period>('start')
  const [isOpen, setOpen] = useState(false)
  const [month, setMonth] = useState(today().slice(0, 7))
  const [error, setError] = useState('')
  useEffect(() => {
    setText(textOf(value))
    setError('')
  }, [value.start, value.end])
  const typed: Period = { start: readDay(text.start), end: readDay(text.end) }

  function open(name: keyof Period) {
    if (isOpen) return
    setMonth((typed[name] || value.end || today()).slice(0, 7))
    setOpen(true)
  }
  /** 늦은 날을 먼저 적었으면 바꿔 준다 */
  const inOrder = ({ start, end }: Period): Period => (start && end && end < start ? { start: end, end: start } : { start, end })
  function limitError(days: Period): string {
    if (!maxDays) return ''
    const { start, end } = inOrder(days)
    if (!start || !end) return '시작일과 종료일 모두 필요'
    return addDays(start, maxDays - 1) < end ? `최대 ${maxDays}일` : ''
  }
  function finish(days: Period) {
    const period = inOrder(days)
    const problem = limitError(period)
    if (problem) {
      setText(textOf(period))
      setError(problem)
      return setOpen(true)
    }
    if (!isSame(period, value)) onPick(period)
    setText(textOf(period))
    setError('')
    setOpen(false)
  }
  /** 적은 날짜로 찾는다. 틀린 날짜가 있으면 알려 주고 그대로 둔다 */
  function submit(period = text) {
    const days = { start: readDay(period.start), end: readDay(period.end) }
    const isWrong = (['start', 'end'] as const).some((name) => period[name].trim() !== '' && days[name] === '')
    if (isWrong) setError('없는 날짜. 예: 2026.12.28')
    else if (days.start > today() || days.end > today()) setError('오늘까지만 가능')
    else return finish(days)
    setOpen(true)
  }
  function type(name: keyof Period, typing: string) {
    const day = /^\d{8}$/.test(typing) ? readDay(typing) : ''
    const next = { ...text, [name]: day ? dots(day) : typing }
    setText(next)
    setError('')
    if (!day) return open(name)
    // 숫자 8개를 다 적으면 다음 칸으로 넘어가고, 종료일이면 바로 찾는다
    if (day <= today()) setMonth(day.slice(0, 7))
    if (name === 'start') inputs.end.current?.focus()
    else submit(next)
  }
  function pickDay(day: string) {
    setError('')
    if (active === 'start') {
      setText({ start: dots(day), end: '' })
      inputs.end.current?.focus()
    } else finish({ start: typed.start, end: day })
  }
  function pressKey(event: KeyboardEvent) {
    if (event.key === 'Escape' && isOpen) setOpen(false)
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement) submit()
  }
  /** 다른 곳으로 옮겨 가면 적은 날짜로 찾는다. 틀린 날짜는 지금 찾은 기간으로 되돌린다 */
  function leave(event: FocusEvent) {
    if (box.current?.contains(event.relatedTarget)) return
    const isGood = (['start', 'end'] as const).every((name) => text[name].trim() === '' || (typed[name] !== '' && typed[name] <= today()))
    finish(isGood && !limitError(typed) ? typed : value)
  }
  useEffect(() => {
    if (!isOpen) return
    // 누를 수 없는 곳을 눌러도 칸에서 빠져나가게 한다
    const closeOutside = (event: PointerEvent) => {
      if (box.current?.contains(event.target as Node)) return
      if (box.current?.contains(document.activeElement)) (document.activeElement as HTMLElement).blur()
      else setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [isOpen])

  const from = typed.start && typed.end && typed.end < typed.start ? typed.end : typed.start
  const to = from === typed.start ? typed.end : typed.start
  const days = Number(addDays(`${moveMonth(month, 1)}-01`, -1).slice(8))
  const input = (name: keyof Period, label: string) => (
    <input
      ref={inputs[name]}
      aria-label={label}
      aria-invalid={error !== '' && text[name].trim() !== '' && (typed[name] === '' || typed[name] > today())}
      placeholder={label}
      inputMode="decimal"
      autoComplete="off"
      maxLength={12}
      value={text[name]}
      onChange={(event) => type(name, event.target.value)}
      onClick={() => open(name)}
      onFocus={(event) => {
        setActive(name)
        event.target.select()
      }}
    />
  )
  return (
    <div ref={box} className="period" role="group" aria-label="기간" onKeyDown={pressKey} onBlur={leave}>
      <div className="period-field">
        {input('start', '시작일')}
        <span aria-hidden>~</span>
        {input('end', '종료일')}
        <button
          type="button"
          className="icon"
          aria-label="달력"
          aria-expanded={isOpen}
          onClick={() => {
            if (isOpen) return setOpen(false)
            inputs.start.current?.focus()
            open('start')
          }}
        >
          <CalendarDays size={16} aria-hidden />
        </button>
      </div>
      {isOpen && (
        <div className="period-panel" role="group" aria-label="기간 선택">
          <div className="period-quick">
            {QUICK.filter(([, period]) => !limitError(period())).map(([name, period]) => (
              <button key={name} type="button" aria-pressed={isSame(period(), typed)} onClick={() => finish(period())}>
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
                const isEdge = day === from || day === to
                const isBetween = from !== '' && from < day && day < to
                return (
                  <button
                    key={day}
                    type="button"
                    style={n === 0 ? { gridColumnStart: new Date(day).getUTCDay() + 1 } : undefined}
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
            <p role="status" className={error ? 'small over' : 'small muted'}>
              {error || (active === 'start' ? '시작일 선택' : '종료일 선택')}
            </p>
          </div>
        </div>
      )}
    </div>
  )
}
