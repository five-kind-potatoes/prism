import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, ChevronsUpDown } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import type { Cell, Table } from './exportFile'

/** value는 정렬할 때 견주는 값이다. null은 늘 맨 뒤로 간다. */
export type Column<T> = {
  name: string
  /** 너비를 정하는 style.css의 클래스 */
  size?: string
  value: (row: T) => string | number | null
  show: (row: T) => ReactNode
  /** 내보낸 파일에 적을 값. 없으면 value를 적는다 */
  file?: (row: T) => Cell
  /** 직원 이름이나 사번이 든 칸. 내보낼 때 가릴 수 있다 */
  isPerson?: boolean
  /** 단추만 있어 정렬하지 않는 칸. 칸 이름은 화면 읽기에만 쓴다 */
  isPlain?: boolean
}

/** 내보낼 표. 화면이 좁아서 숨은 칸도 모두 넣는다 */
export const tableOf = <T,>(title: string, columns: Column<T>[], rows: T[]): Table => ({
  type: 'table',
  title,
  columns: columns.map(({ name, isPerson }) => ({ name, isPerson })),
  rows: rows.map((row) => columns.map(({ value, file = value }) => file(row))),
})

/** 보일 쪽 번호. 많으면 건너뛴 곳을 null로 둔다. 늘 7칸이라 넘겨도 단추가 움직이지 않는다. 예: 1 … 4 5 6 … 12 */
function pagesAround(now: number, last: number): (number | null)[] {
  if (last < 7) return Array.from({ length: last + 1 }, (_, n) => n)
  if (now < 4) return [0, 1, 2, 3, 4, null, last]
  if (now > last - 4) return [0, null, last - 4, last - 3, last - 2, last - 1, last]
  return [0, null, now - 1, now, now + 1, null, last]
}

export type Sort = { name: string; isDown: boolean }

/** 고른 칸으로 정렬한다. 고른 칸이 없으면 rows의 순서 그대로다 */
export function sortRows<T>(rows: T[], columns: Column<T>[], sort: Sort | null): T[] {
  const value = columns.find(({ name }) => name === sort?.name)?.value
  if (!sort || !value) return rows
  return rows.toSorted((a, b) => {
    const [x, y] = [value(a), value(b)]
    if (x === null || y === null) return Number(x === null) - Number(y === null)
    const order = typeof x === 'number' ? x - Number(y) : x.localeCompare(String(y), 'ko', { numeric: true })
    return sort.isDown ? -order : order
  })
}
type Props<T> = { rows: T[]; columns: Column<T>[]; keyOf: (row: T) => string; /** 주면 줄을 눌러 자세히 볼 수 있다 */ onPick?: (row: T) => void; canPick?: (row: T) => boolean; check?: Check<T> }
/** 맨 앞에 두는 체크 칸. 체크한 줄은 keyOf의 값으로 기억한다 */
type Check<T> = { checked: ReadonlySet<string>; canCheck: (row: T) => boolean; labelOf: (row: T) => string; onCheck: (keys: string[], isOn: boolean) => void }

/** 칸 이름을 눌러 정렬하는 표. 글자는 가나다순부터, 숫자는 큰 것부터 보인다 */
export function SortTable<T>({ rows, first, sorting, pageSize = Infinity, search = '', ...rest }: Props<T> & { /** 처음에 정렬할 칸. 없으면 rows의 순서대로 보인다 */ first?: string; /** 화면이 지금 정렬을 알아야 하면 useState를 넘긴다. 이때 first는 쓰지 않는다 */ sorting?: readonly [Sort | null, (sort: Sort) => void]; /** 주면 이만큼씩 쪽을 나눈다 */ pageSize?: number; /** 찾는 조건. 바뀌면 첫 쪽으로 간다 */ search?: string }) {
  const own = useState<Sort | null>(first === undefined ? null : { name: first, isDown: true })
  const [sort, setSort] = sorting ?? own
  const [page, setPage] = useState(0)
  const [before, setBefore] = useState(search)
  if (search !== before) {
    setBefore(search)
    setPage(0)
  }
  const shown = sortRows(rows, rest.columns, sort)
  const last = Math.max(0, Math.ceil(rows.length / pageSize) - 1)
  const now = Math.min(page, last) // 다시 읽어서 줄이 줄었을 수 있다
  return (
    <PagedTable
      {...rest}
      rows={last ? shown.slice(now * pageSize, (now + 1) * pageSize) : shown}
      sort={sort}
      onSort={(next) => {
        setSort(next)
        setPage(0)
      }}
      page={now}
      last={last}
      onPage={setPage}
    />
  )
}

/** 정렬과 쪽 나누기를 밖에서 하는 표. 서버가 한 쪽씩 줄 때 바로 쓴다 */
export function PagedTable<T>({ rows, columns, keyOf, onPick, canPick = () => true, check, sort, onSort, page: now, last, onPage: setPage }: Props<T> & { sort: Sort | null; onSort: (sort: Sort) => void; page: number; /** 마지막 쪽. 첫 쪽이 0이다 */ last: number; onPage: (page: number) => void }) {
  const checkable = check ? rows.filter(check.canCheck).map(keyOf) : []
  const table = (
    <table className="usage-table sort-table">
      <thead>
        <tr className="small muted">
          {check && (
            <th className="c-check">
              <input type="checkbox" aria-label="이 쪽 모두 선택" disabled={checkable.length === 0} checked={checkable.length > 0 && checkable.every((key) => check.checked.has(key))} onChange={(event) => check.onCheck(checkable, event.target.checked)} />
            </th>
          )}
          {columns.map(({ name, size, value, isPlain }) => {
            if (isPlain) return <th key={name} className={size} aria-label={name} />
            const isSorted = sort?.name === name
            const Icon = !isSorted ? ChevronsUpDown : sort.isDown ? ArrowDown : ArrowUp
            return (
              <th key={name} className={size} aria-sort={!isSorted ? undefined : sort.isDown ? 'descending' : 'ascending'}>
                <button onClick={() => onSort({ name, isDown: isSorted ? !sort.isDown : rows.some((row) => typeof value(row) === 'number') })}>
                  {name}
                  <Icon size={13} aria-hidden />
                </button>
              </th>
            )
          })}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const pick = onPick && canPick(row) ? () => onPick(row) : undefined
          return (
            <tr key={keyOf(row)} className={pick && 'pickable'} onClick={pick}>
              {check && (
                <td className="c-check" onClick={(event) => event.stopPropagation()}>
                  <input type="checkbox" aria-label={`${check.labelOf(row)} 선택`} disabled={!check.canCheck(row)} checked={check.canCheck(row) && check.checked.has(keyOf(row))} onChange={(event) => check.onCheck([keyOf(row)], event.target.checked)} />
                </td>
              )}
              {columns.map(({ name, size, show, isPlain }, n) =>
                n === 0 ? (
                  <th key={name} className={size} scope="row">
                    {/* 키보드로는 이 버튼을 쓴다. 누르면 줄의 onClick이 받는다 */}
                    {pick ? <button className="link">{show(row)}</button> : show(row)}
                  </th>
                ) : (
                  <td key={name} className={size} data-label={isPlain ? undefined : name}>
                    {show(row)}
                  </td>
                ),
              )}
            </tr>
          )
        })}
      </tbody>
    </table>
  )
  if (!last) return table
  return (
    <>
      {table}
      <div className="table-pages" role="group" aria-label="쪽">
        <button className="icon" aria-label="이전 쪽" disabled={now === 0} onClick={() => setPage(now - 1)}>
          <ChevronLeft size={16} aria-hidden />
        </button>
        {pagesAround(now, last).map((n, i) =>
          n === null ? (
            <span key={`gap-${i}`} aria-hidden>
              …
            </span>
          ) : (
            <button key={n} aria-label={`${n + 1}쪽`} aria-current={n === now ? 'page' : undefined} onClick={() => setPage(n)}>
              {n + 1}
            </button>
          ),
        )}
        <button className="icon" aria-label="다음 쪽" disabled={now === last} onClick={() => setPage(now + 1)}>
          <ChevronRight size={16} aria-hidden />
        </button>
      </div>
    </>
  )
}
