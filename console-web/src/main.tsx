import { Building2, ChartColumn, Cpu, FileClock, House, type LucideIcon, Menu, Scale, ShieldCheck, Wallet } from 'lucide-react'
import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css'
import { type ReactNode, StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { BudgetPage } from './BudgetPage'
import { BUDGET_REQUESTS } from './budgetRequests'
import { HIGH_TIER_REQUESTS } from './highTierRequests'
import { FIRST_PAGE, MENU } from './menu'
import { RequestBoard } from './RequestBoard'
import './style.css'
import { type Login, LOGINS } from './tempLogin'

// 만든 화면만 넣는다. 여기 없는 세부 메뉴는 "준비 중"으로 보인다.
const READY: Record<string, (login: Login) => ReactNode> = {
  '예산/예산 배분': (login) => <BudgetPage key={login.id} login={login} />,
  '예산/예산 신청': (login) => <RequestBoard key={`budget-${login.id}`} login={login} view={BUDGET_REQUESTS} />,
  // 사용자 목록(A3-6~11)은 아직 없어서 고성능 업무 신청(A3-12)만 보인다
  '조직/사용자관리': (login) => (
    <>
      <h2 className="part">고성능 업무 신청</h2>
      <RequestBoard key={`high-tier-${login.id}`} login={login} view={HIGH_TIER_REQUESTS} />
    </>
  ),
}

const ICONS: Record<string, LucideIcon> = {
  홈: House,
  예산: Wallet,
  조직: Building2,
  'AI 모델관리': Cpu,
  감사: FileClock,
  보안: ShieldCheck,
  정책: Scale,
  통계: ChartColumn,
}

const ALL_PAGES = MENU.flatMap((menu) => menu.pages.map((page) => `${menu.name}/${page}`))

/** 주소의 # 뒤에 적힌 화면. 새로고침하거나 뒤로 가도 보던 화면이 나온다. */
function usePage(): string {
  const read = () => ALL_PAGES.find((page) => `#${encodeURI(page)}` === location.hash) ?? FIRST_PAGE
  const [page, setPage] = useState(read)
  useEffect(() => {
    const update = () => setPage(read())
    addEventListener('hashchange', update)
    return () => removeEventListener('hashchange', update)
  }, [])
  return page
}

function MenuLink({ page, current, label, icon: Icon }: { page: string; current: string; label: string; icon?: LucideIcon }) {
  return (
    <a href={`#${encodeURI(page)}`} aria-current={page === current ? 'page' : undefined}>
      {Icon && <Icon size={17} aria-hidden />}
      <span>{label}</span>
      {!READY[page] && <span className="soon">준비 중</span>}
    </a>
  )
}

function App() {
  const [login, setLogin] = useState(LOGINS[0])
  const page = usePage()
  const [isMenuOpen, setIsMenuOpen] = useState(false) // 좁은 화면에서만 쓴다
  useEffect(() => setIsMenuOpen(false), [page])
  const [menuName, pageName] = page.split('/')
  return (
    <div className="layout">
      <aside className={isMenuOpen ? 'open' : ''}>
        <div className="brand">
          <div className="logo">Prism</div>
          <span className="tag">관리자 콘솔</span>
          <button className="icon menu-button" aria-label="메뉴" aria-expanded={isMenuOpen} onClick={() => setIsMenuOpen(!isMenuOpen)}>
            <Menu size={20} aria-hidden />
          </button>
        </div>
        <nav>
          {MENU.map(({ name, pages }) => {
            const Icon = ICONS[name]
            return pages.length === 1 ? (
              <MenuLink key={name} page={`${name}/${pages[0]}`} current={page} label={name} icon={ICONS[name]} />
            ) : (
              <details key={name} open={name === menuName}>
                <summary>
                  <Icon size={17} aria-hidden />
                  <span>{name}</span>
                </summary>
                {pages.map((child) => (
                  <MenuLink key={child} page={`${name}/${child}`} current={page} label={child} />
                ))}
              </details>
            )
          })}
        </nav>
        <label className="login">
          임시 로그인
          <select value={login.id} onChange={(event) => setLogin(LOGINS.find((l) => l.id === Number(event.target.value))!)}>
            {LOGINS.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
      </aside>
      <main>
        <header>
          <h1>{pageName}</h1>
          {READY[page] && <span className="tag">가짜 자료</span>}
        </header>
        <div className="content">{READY[page]?.(login) ?? <p className="muted">준비 중인 화면이에요.</p>}</div>
      </main>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
