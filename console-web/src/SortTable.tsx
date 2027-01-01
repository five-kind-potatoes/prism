import { ArrowDown, ArrowUp, ChevronsUpDown } from 'lucide-react'
import { type ReactNode, useState } from 'react'

/** value는 정렬할 때 견주는 값이다. null은 늘 맨 뒤로 간다. */
export type Column<T> = { name: string; value: (row: T) => string | number | null; show: (row: T) => ReactNode }

/** 칸 이름을 눌러 정렬하는 표. 글자는 가나다순부터, 숫자는 큰 것부터 보인다 */
export function SortTable<T>({ rows, columns, first, keyOf, onPick, canPick = () => true }: { rows: T[]; columns: Column<T>[]; first: string; keyOf: (row: T) => string; /** 주면 줄을 눌러 자세히 볼 수 있다 */ onPick?: (row: T) => void; canPick?: (row: T) => boolean }) {
  const [sort, setSort] = useState({ name: first, isDown: true })
  const value = columns.find(({ name }) => name === sort.name)!.value
  const shown = rows.toSorted((a, b) => {
    const [x, y] = [value(a), value(b)]
    if (x === null || y === null) return Number(x === null) - Number(y === null)
    const order = typeof x === 'number' ? x - Number(y) : x.localeCompare(String(y), 'ko', { numeric: true })
    return sort.isDown ? -order : order
  })
  return (
    <table className="usage-table sort-table">
      <thead>
        <tr className="small muted">
          {columns.map(({ name }, n) => {
            const isSorted = sort.name === name
            const Icon = !isSorted ? ChevronsUpDown : sort.isDown ? ArrowDown : ArrowUp
            return (
              <th key={name} aria-sort={!isSorted ? undefined : sort.isDown ? 'descending' : 'ascending'}>
                <button onClick={() => setSort({ name, isDown: isSorted ? !sort.isDown : n > 0 })}>
                  {name}
                  <Icon size={13} aria-hidden />
                </button>
              </th>
            )
          })}
        </tr>
      </thead>
      <tbody>
        {shown.map((row) => {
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
}
