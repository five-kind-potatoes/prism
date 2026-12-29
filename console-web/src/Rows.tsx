import { type ReactNode, useEffect, useRef, useState } from 'react'

/** 처음에 보여주는 줄 수. 나머지는 더 보기를 누르면 나온다. */
const FIRST_ROWS = 5

/** 앞의 몇 줄만 보여주고 나머지는 눌러서 편다. footer는 모두 폈을 때만 보인다. */
export function Rows<T>({ items, unit, footer, children }: { items: T[]; unit: string; footer?: ReactNode; children: (item: T) => ReactNode }) {
  const [isOpen, setIsOpen] = useState(false)
  const list = useRef<HTMLUListElement>(null)
  useEffect(() => {
    // 누른 버튼이 사라지므로 새로 나온 첫 줄로 초점을 옮긴다
    const row = isOpen && (list.current?.children[FIRST_ROWS] as HTMLElement | undefined)
    if (!row) return
    row.tabIndex = -1 // 누를 것이 없는 줄에도 초점을 둘 수 있게 한다
    ;(row.querySelector('a') ?? row).focus()
  }, [isOpen])
  const hidden = isOpen ? 0 : Math.max(items.length - FIRST_ROWS, 0)
  return (
    <>
      <ul className="rows" ref={list}>
        {items.slice(0, items.length - hidden).map(children)}
      </ul>
      {hidden > 0 ? (
        <button className="more" onClick={() => setIsOpen(true)}>
          {hidden}
          {unit} 더 보기
        </button>
      ) : (
        footer
      )}
    </>
  )
}
