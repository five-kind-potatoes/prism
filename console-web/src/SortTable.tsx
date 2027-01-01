import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, ChevronsUpDown } from 'lucide-react'
import { type ReactNode, useState } from 'react'

/** value는 정렬할 때 견주는 값이다. null은 늘 맨 뒤로 간다. */
export type Column<T> = { name: string; value: (row: T) => string | number | null; show: (row: T) => ReactNode }

/** 보일 쪽 번호. 많으면 건너뛴 곳을 null로 둔다. 늘 7칸이라 넘겨도 단추가 움직이지 않는다. 예: 1 … 4 5 6 … 12 */
function pagesAround(now: number, last: number): (number | null)[] {
  if (last < 7) return Array.from({ length: last + 1 }, (_, n) => n)
  if (now < 4) return [0, 1, 2, 3, 4, null, last]
  if (now > last - 4) return [0, null, last - 4, last - 3, last - 2, last - 1, last]
  return [0, null, now - 1, now, now + 1, null, last]
}

export type Sort = { name: string; isDown: boolean }
type Props<T> = { rows: T[]; columns: Column<T>[]; keyOf: (row: T) => string; /** 주면 줄을 눌러 자세히 볼 수 있다 */ onPick?: (row: T) => void; canPick?: (row: T) => boolean }

/** 칸 이름을 눌러 정렬하는 표. 글자는 가나다순부터, 숫자는 큰 것부터 보인다 */
export function SortTable<T>({ rows, first, pageSize = Infinity, ...rest }: Props<T> & { first: string; /** 주면 이만큼씩 쪽을 나눈다 */ pageSize?: number }) {
  const [sort, setSort] = useState<Sort>({ name: first, isDown: true })
  const [page, setPage] = useState(0)
  const value = rest.columns.find(({ name }) => name === sort.name)!.value
  const shown = rows.toSorted((a, b) => {
    const [x, y] = [value(a), value(b)]
    if (x === null || y === null) return Number(x === null) - Number(y === null)
    const order = typeof x === 'number' ? x - Number(y) : x.localeCompare(String(y), 'ko', { numeric: true })
    return sort.isDown ? -order : order
  })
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
export function PagedTable<T>({ rows, columns, keyOf, onPick, canPick = () => true, sort, onSort, page: now, last, onPage: setPage }: Props<T> & { sort: Sort; onSort: (sort: Sort) => void; page: number; /** 마지막 쪽. 첫 쪽이 0이다 */ last: number; onPage: (page: number) => void }) {
  const table = (
    <table className="usage-table sort-table">
      <thead>
        <tr className="small muted">
          {columns.map(({ name }, n) => {
            const isSorted = sort.name === name
            const Icon = !isSorted ? ChevronsUpDown : sort.isDown ? ArrowDown : ArrowUp
            return (
              <th key={name} aria-sort={!isSorted ? undefined : sort.isDown ? 'descending' : 'ascending'}>
                <button onClick={() => onSort({ name, isDown: isSorted ? !sort.isDown : n > 0 })}>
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
              {columns.map(({ name, show }, n) =>
                n === 0 ? (
                  <th key={name} scope="row">
                    {/* 키보드로는 이 버튼을 쓴다. 누르면 줄의 onClick이 받는다 */}
                    {pick ? <button className="link">{show(row)}</button> : show(row)}
                  </th>
                ) : (
                  <td key={name} data-label={name}>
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
