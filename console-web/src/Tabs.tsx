import { X } from 'lucide-react'
import { type DragEvent, type MouseEvent, useEffect, useState } from 'react'
import { FIRST_PAGE, pageLink } from './menu'

const SAVED = 'prism-tabs'
const MAX_TABS = 10 // 넘으면 가장 먼저 연 탭을 닫는다

/** 탭 하나. openedAt은 연 시각이다. link는 그 화면에서 마지막으로 보던 주소라서, 요청 상세를 보다가 다른 탭에 다녀와도 그대로 열린다 */
type Tab = { page: string; link: string; openedAt: number }

/** 새로고침해도 열어 둔 탭이 남는다. 브라우저 탭을 닫으면 지워진다 */
function savedTabs(pages: string[]): Tab[] {
  try {
    const saved: Tab[] = JSON.parse(sessionStorage.getItem(SAVED) ?? '[]')
    return saved.filter((tab) => pages.includes(tab.page) && tab.link.startsWith(pageLink(tab.page)))
  } catch {
    return []
  }
}

/** 새 탭을 맨 오른쪽에 연다. 탭은 끌어서 옮길 수 있으므로 자리가 아니라 연 시각을 보고 닫는다 */
function openTab(tabs: Tab[], tab: Tab): Tab[] {
  const oldest = tabs.length >= MAX_TABS && tabs.reduce((a, b) => (b.openedAt < a.openedAt ? b : a))
  return [...tabs.filter((other) => other !== oldest), tab]
}

/** 열어 본 화면을 크롬처럼 위쪽에 탭으로 둔다. 화면은 탭을 누를 때 새로 읽으므로 늘 최신 값이 보인다 */
export function OpenTabs({ page, link, pages }: { page: string; link: string; pages: string[] }) {
  const [tabs, setTabs] = useState(() => savedTabs(pages))
  const [dragged, setDragged] = useState('') // 끌고 있는 탭의 화면
  useEffect(() => {
    setTabs((before) => (before.some((tab) => tab.page === page) ? before.map((tab) => (tab.page === page ? { ...tab, link } : tab)) : openTab(before, { page, link, openedAt: Date.now() })))
  }, [page, link])
  useEffect(() => sessionStorage.setItem(SAVED, JSON.stringify(tabs)), [tabs])
  // 탭이 많아 옆으로 밀려 있으면 지금 탭이 보이게 한다
  useEffect(() => {
    document.querySelector('.open-tabs [aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [page, tabs.length])

  const isOnlyHome = tabs.length === 1 && tabs[0].page === FIRST_PAGE

  /** 보던 탭을 닫으면 오른쪽 탭, 없으면 왼쪽 탭으로 간다. 마지막 탭이면 홈을 연다 */
  function close(event: MouseEvent<HTMLElement>, index: number) {
    event.preventDefault()
    if (isOnlyHome) return
    const item = event.currentTarget.closest('li')
    ;(item?.nextElementSibling ?? item?.previousElementSibling)?.querySelector('a')?.focus()
    // 닫은 화면이 뒤로 가기에 남지 않게 주소를 바꿔 쓴다
    if (tabs[index].page === page) location.replace((tabs[index + 1] ?? tabs[index - 1])?.link ?? pageLink(FIRST_PAGE))
    setTabs(tabs.filter((_, i) => i !== index))
  }

  /** 끌고 있는 탭을 지나가는 탭의 자리로 옮긴다 */
  function moveTo(event: DragEvent, index: number) {
    if (!dragged) return // 파일이나 글자를 끌어온 것이다
    event.preventDefault()
    if (tabs[index].page === dragged) return
    const rest = tabs.filter((tab) => tab.page !== dragged)
    setTabs([...rest.slice(0, index), ...tabs.filter((tab) => tab.page === dragged), ...rest.slice(index)])
  }

  return (
    <ul className="open-tabs" aria-label="열어 둔 화면">
      {tabs.map((tab, index) => {
        const name = tab.page.split('/')[1]
        return (
          <li
            key={tab.page}
            className={tab.page === dragged ? 'dragged' : undefined}
            draggable
            onDragStart={(event) => {
              event.dataTransfer.effectAllowed = 'move'
              event.dataTransfer.setData('text/plain', name) // 파이어폭스는 값이 있어야 끌린다
              setDragged(tab.page)
            }}
            onDragOver={(event) => moveTo(event, index)}
            onDrop={(event) => event.preventDefault()}
            onDragEnd={() => setDragged('')}
          >
            {/* 가운데 버튼으로 눌러도 닫힌다 */}
            <a href={tab.link} draggable={false} title={tab.page.replace('/', ' > ')} aria-current={tab.page === page ? 'page' : undefined} onAuxClick={(event) => event.button === 1 && close(event, index)}>
              {name}
            </a>
            {!isOnlyHome && (
              <button aria-label={`${name} 탭 닫기`} title="탭 닫기" onClick={(event) => close(event, index)}>
                <X size={14} aria-hidden />
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
}
