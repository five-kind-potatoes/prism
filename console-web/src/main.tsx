import { Building2, ChartColumn, ChevronRight, Cpu, FileClock, House, LogOut, type LucideIcon, Menu, PanelLeftClose, PanelLeftOpen, Route, Scale, ShieldCheck, Star, UserRound, Wallet } from 'lucide-react'
import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css'
import { type ReactNode, StrictMode, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { ACCOUNT_PAGE, AccountPage, PERMISSION_PAGE } from './AccountPage'
import { ACTION_PAGE, ActionPage } from './ActionPage'
import { ALIAS_PAGE, AliasPage } from './AliasPage'
import { AiStatusPage, STATUS_PAGE } from './AiStatus'
import { APPROVAL_PAGE, ApprovalPage, type Inbox, loadInbox, waitingCount } from './ApprovalPage'
import { AutoRouterPage, ROUTER_PAGE } from './AutoRouterPage'
import { BUDGET_PAGE, BudgetPage } from './BudgetPage'
import { BUDGET_REQUEST_PAGE, BudgetRequestPage } from './BudgetRequestPage'
import { GuardPage } from './GuardPage'
import { HOME_PAGE, HomePage } from './HomePage'
import { MCP_PAGE, McpPage } from './McpPage'
import { MODEL_PAGE, ModelPage } from './ModelPage'
import { MY_PAGE, MyPage } from './MyPage'
import { KEY_PAGE, KeyPage } from './KeyPage'
import type { Me, Permission } from './consoleApi'
import { type Loading, useLoad } from './load'
import { can, LoginGate, logout } from './login'
import { ConnectPage, connecting } from './ConnectPage'
import { LoginTimer } from './LoginTimer'
import { LOGIN_SETTINGS_PAGE, LoginSettingsPage } from './LoginSettingsPage'
import { MENU, pageLink } from './menu'
import { GUARDRAIL_PAGE } from './PolicyGuardrails'
import { POLICY_PAGE, PolicyManage } from './PolicyManage'
import { POLICY_HOME, PolicyOverview } from './PolicyOverview'
import { REQUEST_PAGE, RequestsPage } from './RecentRequests'
import { ROUTE_LOG_PAGE, RouteLogPage } from './RouteLogPage'
import './style.css'
import { EXCEPTION_PAGE, SecurityExceptionPage } from './SecurityExceptionPage'
import { SECURITY_PAGE, SecurityPage } from './SecurityPage'
import { SECURITY_STATS_PAGE, SecurityStatsPage } from './SecurityStatsPage'
import { OpenTabs } from './Tabs'
import { TEAM_PAGE, TeamPage } from './TeamPage'
import { ThemeSwitch } from './theme'
import { TodoCard } from './TodoCard'
import { USAGE_PAGE, UsagePage } from './UsagePage'
import { PermissionPage } from './RolePage'
import { roleName } from './roles'

// 지금 서버와 연결한 화면만 넣는다. 여기 없는 세부 메뉴는 "준비 중"으로 보인다.
// 다른 화면의 코드는 src에 있지만 예시 데이터나 아직 없는 API를 쓰므로, 하나씩 연결할 때 넣는다.
type PageProps = {
  /** 주소 끝의 번호 */
  id?: number
  /** 주소 끝의 요청 ID(UUID) */
  requestId?: string
  /** 주소 끝에 적힌 화면 안의 탭 */
  section?: string
  me: Me
  /** 내가 결재할 신청 */
  inbox: Loading<Inbox>
}
const READY: Record<string, (props: PageProps) => ReactNode> = {
  [HOME_PAGE]: ({ inbox }) => <HomePage waiting={waitingCount(inbox.data)} />,
  [MY_PAGE]: ({ inbox }) => (
    <MyPage>
      <TodoCard inbox={inbox} />
    </MyPage>
  ),
  [APPROVAL_PAGE]: ({ me, inbox, section }) => <ApprovalPage myName={me.name} inbox={inbox} first={section} />,
  [USAGE_PAGE]: () => <UsagePage />,
  [SECURITY_STATS_PAGE]: () => <SecurityStatsPage />,
  [REQUEST_PAGE]: ({ requestId, section }) => <RequestsPage id={requestId} section={section} />,
  [BUDGET_PAGE]: () => <BudgetPage />,
  [BUDGET_REQUEST_PAGE]: ({ inbox }) => <BudgetRequestPage inbox={inbox} />,
  [TEAM_PAGE]: () => <TeamPage />,
  [STATUS_PAGE]: () => <AiStatusPage />,
  [MODEL_PAGE]: () => <ModelPage />,
  [ALIAS_PAGE]: () => <AliasPage />,
  [ROUTER_PAGE]: ({ me }) => <AutoRouterPage isAdmin={me.role === 'admin'} />,
  [ROUTE_LOG_PAGE]: () => <RouteLogPage />,
  [MCP_PAGE]: () => <McpPage />,
  [KEY_PAGE]: ({ id }) => <KeyPage key={id} focusId={id} />,
  [ACCOUNT_PAGE]: ({ me }) => <AccountPage myNo={me.employee_no} />,
  [PERMISSION_PAGE]: ({ me }) => <PermissionPage myNo={me.employee_no} />,
  [LOGIN_SETTINGS_PAGE]: () => <LoginSettingsPage />,
  [ACTION_PAGE]: ({ section }) => <ActionPage key={section} first={section === 'security' ? '보안' : ''} />,
  // 배치를 보려고 먼저 넣은 예시 화면. 서버 값이 아니다
  [SECURITY_PAGE]: ({ me }) => <SecurityPage myNo={me.employee_no} />,
  [GUARDRAIL_PAGE]: () => <GuardPage />,
  [POLICY_HOME]: () => <PolicyOverview />,
  [POLICY_PAGE]: ({ id }) => <PolicyManage id={id} />,
  [EXCEPTION_PAGE]: ({ inbox }) => <SecurityExceptionPage inbox={inbox} />,
}

/** 화면마다 필요한 권한. 여기 없는 화면은 전체 관리자에게만 보인다 */
const NEEDED: Record<string, Permission> = {
  [USAGE_PAGE]: 'stats.view',
  [SECURITY_STATS_PAGE]: 'security_record.view',
  [REQUEST_PAGE]: 'record.view',
  [BUDGET_PAGE]: 'budget.view',
  [BUDGET_REQUEST_PAGE]: 'budget.view',
  [TEAM_PAGE]: 'team.edit',
  [STATUS_PAGE]: 'model.view',
  [MODEL_PAGE]: 'model.view',
  [ALIAS_PAGE]: 'model.view',
  [ROUTER_PAGE]: 'model.view',
  [ROUTE_LOG_PAGE]: 'record.view',
  [MCP_PAGE]: 'model.view',
  [KEY_PAGE]: 'key.view',
  [SECURITY_PAGE]: 'security.edit',
  [GUARDRAIL_PAGE]: 'guardrail.edit',
  [POLICY_HOME]: 'policy.view',
  [POLICY_PAGE]: 'policy.view',
  [EXCEPTION_PAGE]: 'security_record.view',
  [ACTION_PAGE]: 'security_record.view',
}
/** 모든 직원이 쓰는 화면. 콘솔 역할이 없으면 이것만 보인다 */
const FOR_ALL = [MY_PAGE, APPROVAL_PAGE]
const isEmployee = (me: Me) => Object.keys(me.permissions).length === 0
const canOpen = (page: string, me: Me) => me.role === 'admin' || FOR_ALL.includes(page) || (page === HOME_PAGE && !isEmployee(me)) || (page in NEEDED && can(NEEDED[page]))

const ICONS: Record<string, LucideIcon> = {
  홈: House,
  '내 페이지': UserRound,
  예산: Wallet,
  조직: Building2,
  'AI 모델관리': Cpu,
  '모델 라우팅': Route,
  감사: FileClock,
  보안: ShieldCheck,
  정책: Scale,
  통계: ChartColumn,
}

type MenuList = typeof MENU
const pagesOf = (menus: MenuList) => menus.flatMap((menu) => menu.pages.map((page) => `${menu.name}/${page}`))
/** 볼 수 있는 화면만 남긴 메뉴 */
const menuFor = (me: Me): MenuList => MENU.map(({ name, pages }) => ({ name, pages: pages.filter((page) => canOpen(`${name}/${page}`, me)) })).filter(({ pages }) => pages.length > 0)

/** 주소의 # 뒤에 적힌 화면. 새로고침하거나 뒤로 가도 보던 화면이 나온다. */
function usePage(pages: string[]): { page: string; link: string; id?: number; requestId?: string; section?: string } {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const update = () => setHash(location.hash)
    addEventListener('hashchange', update)
    return () => removeEventListener('hashchange', update)
  }, [])
  const [, link, id, requestId, section] = hash.match(/^(.*?)(?:\/(?:(\d+)|([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})|(security|blocked|masked|[eb]\d+|budget|hits\?.*)))?$/)!
  const page = pages.find((page) => pageLink(page) === link)
  return page ? { page, link: hash, id: id ? Number(id) : undefined, requestId, section } : { page: pages[0], link: pageLink(pages[0]) }
}

/** 별표를 누른 화면. 이 브라우저에만, 로그인한 사람별로 저장한다 */
function useFavorites(employee: string, pages: string[]) {
  const key = `prism-favorites:${employee}`
  const [saved, setSaved] = useState<string[]>(() => {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
      return Array.isArray(value) ? value.filter((page) => typeof page === 'string') : []
    } catch {
      return []
    }
  })
  const toggle = (page: string) => {
    const next = saved.includes(page) ? saved.filter((p) => p !== page) : [...saved, page]
    localStorage.setItem(key, JSON.stringify(next))
    setSaved(next)
  }
  return { favorites: saved.filter((page) => pages.includes(page)), toggle }
}

function StarButton({ page, isOn, toggle }: { page: string; isOn: boolean; toggle: (page: string) => void }) {
  return (
    <button className="star" aria-label={`${page.split('/')[1]} 즐겨찾기`} aria-pressed={isOn} title={isOn ? '즐겨찾기 해제' : '즐겨찾기 추가'} onClick={() => toggle(page)}>
      <Star size={14} aria-hidden />
    </button>
  )
}

/** 메뉴에 붙는 결재대기 건수 */
const WaitingBadge = ({ count }: { count: number }) =>
  count > 0 && (
    <span className="menu-count" title={`결재대기 ${count}건`}>
      {count}
    </span>
  )

function MenuLink({ page, current, label, icon: Icon, count = 0 }: { page: string; current: string; label: string; icon?: LucideIcon; count?: number }) {
  return (
    <a href={pageLink(page)} aria-current={page === current ? 'page' : undefined}>
      {Icon && <Icon size={17} aria-hidden />}
      <span>{label}</span>
      <WaitingBadge count={count} />
      {!READY[page] && <span className="soon">준비 중</span>}
    </a>
  )
}

/** 위쪽 경로의 큰 메뉴 이름. 큰 메뉴에는 자기 화면이 없어서, 누르면 그 안의 화면들을 펼친다 */
function MenuPath({ menus, name, current }: { menus: MenuList; name: string; current: string }) {
  const panel = useRef<HTMLElement>(null)
  return (
    <>
      <button className="path-button" popoverTarget="path-panel" title={`${name} 메뉴 보기`}>
        {name}
      </button>
      {/* 바깥을 누르거나 Esc를 누르면 브라우저가 닫는다 */}
      <nav ref={panel} id="path-panel" className="path-panel" popover="auto" aria-label={`${name} 메뉴`} onClick={(event) => (event.target as HTMLElement).closest('a') && panel.current?.hidePopover()}>
        {menus.find((menu) => menu.name === name)?.pages.map((child) => (
          <MenuLink key={child} page={`${name}/${child}`} current={current} label={child} />
        ))}
      </nav>
    </>
  )
}

function App({ me }: { me: Me }) {
  const [menus] = useState(() => menuFor(me))
  const [allPages] = useState(() => pagesOf(menus))
  const { favorites, toggle } = useFavorites(me.employee_no, allPages)
  const { page, link, id, requestId, section } = usePage(allPages)
  const [isMenuHidden, setIsMenuHidden] = useState(() => localStorage.getItem('prism-menu') === 'hidden') // 넓은 화면에서만 쓴다
  const [isMenuOpen, setIsMenuOpen] = useState(false) // 좁은 화면에서만 쓴다
  const [menuName, pageName] = page.split('/')
  const [openMenus, setOpenMenus] = useState([menuName]) // 펼쳐 둔 큰 메뉴. 다른 화면으로 가도 접지 않는다
  const inbox = useLoad(loadInbox)
  // 메뉴 옆에 보이는 기다리는 건수
  const counts: Record<string, number> = { [APPROVAL_PAGE]: waitingCount(inbox.data), [EXCEPTION_PAGE]: inbox.data?.reviews.length ?? 0, [BUDGET_REQUEST_PAGE]: inbox.data?.budgetReviews.length ?? 0 }
  useEffect(() => {
    inbox.retry() // 그사이 온 결재가 있을 수 있어, 화면을 옮길 때마다 다시 읽는다
    setIsMenuOpen(false)
    toggleMenu(menuName, true)
  }, [page])

  function toggleMenu(name: string, isOpen: boolean) {
    setOpenMenus((before) => (before.includes(name) === isOpen ? before : isOpen ? [...before, name] : before.filter((menu) => menu !== name)))
  }

  /** 왼쪽 메뉴를 숨기거나 다시 연다. 새로고침해도 그대로다. 누른 버튼이 사라지므로 새로 나온 버튼으로 초점을 옮긴다 */
  function hideMenu(isHidden: boolean) {
    flushSync(() => setIsMenuHidden(isHidden))
    localStorage.setItem('prism-menu', isHidden ? 'hidden' : 'shown')
    document.getElementById(isHidden ? 'show-menu' : 'hide-menu')?.focus()
  }

  const PageIcon = ICONS[menuName]
  return (
    <div className={isMenuHidden ? 'layout menu-hidden' : 'layout'}>
      <aside className={isMenuOpen ? 'open' : ''}>
        <div className="brand">
          <div className="logo">Prism</div>
          <span className="tag">{isEmployee(me) ? '직원 페이지' : '관리자 콘솔'}</span>
          <button id="hide-menu" className="icon menu-toggle" aria-label="메뉴 숨기기" title="메뉴 숨기기" onClick={() => hideMenu(true)}>
            <PanelLeftClose size={18} aria-hidden />
          </button>
          <button className="icon menu-button" aria-label="메뉴" aria-expanded={isMenuOpen} onClick={() => setIsMenuOpen(!isMenuOpen)}>
            <Menu size={20} aria-hidden />
          </button>
        </div>
        <nav>
          {favorites.length > 0 && (
            <div className="favorites" role="group" aria-label="즐겨찾기">
              <div className="small muted">즐겨찾기</div>
              {favorites.map((favorite) => (
                <div key={favorite} className="nav-row">
                  <MenuLink page={favorite} current={page} label={favorite.split('/')[1]} count={counts[favorite] ?? 0} />
                  <StarButton page={favorite} isOn toggle={toggle} />
                </div>
              ))}
            </div>
          )}
          {menus.map(({ name, pages }) => {
            const Icon = ICONS[name]
            return name === pages[0] ? (
              <MenuLink key={name} page={`${name}/${pages[0]}`} current={page} label={name} icon={ICONS[name]} />
            ) : (
              <details key={name} open={openMenus.includes(name)} onToggle={(event) => toggleMenu(name, event.currentTarget.open)}>
                <summary>
                  <Icon size={17} aria-hidden />
                  <span>{name}</span>
                  {/* 접혀 있을 때만. 펼치면 그 화면 이름 옆에 보인다 */}
                  {!openMenus.includes(name) && <WaitingBadge count={pages.reduce((sum, child) => sum + (counts[`${name}/${child}`] ?? 0), 0)} />}
                </summary>
                {pages.map((child) => (
                  <div key={child} className="nav-row">
                    <MenuLink page={`${name}/${child}`} current={page} label={child} count={counts[`${name}/${child}`] ?? 0} />
                    <StarButton page={`${name}/${child}`} isOn={favorites.includes(`${name}/${child}`)} toggle={toggle} />
                  </div>
                ))}
              </details>
            )
          })}
        </nav>
        <div className="login">
          <span className="avatar" aria-hidden>
            {me.name.slice(0, 1)}
          </span>
          <div>
            <b>{me.name}</b>
            <div>{[roleName(me.role), me.team].filter(Boolean).join(' · ')}</div>
          </div>
          <button className="icon" aria-label="로그아웃" title="로그아웃" onClick={() => void logout()}>
            <LogOut size={16} aria-hidden />
          </button>
        </div>
      </aside>
      <main>
        <div className="top">
          <OpenTabs page={page} link={link} pages={allPages} />
          <header>
            {isMenuHidden && (
              <button id="show-menu" className="icon menu-toggle" aria-label="메뉴 열기" title="메뉴 열기" onClick={() => hideMenu(false)}>
                <PanelLeftOpen size={18} aria-hidden />
              </button>
            )}
            <PageIcon size={18} aria-hidden />
            {menuName !== pageName && (
              <>
                <MenuPath menus={menus} name={menuName} current={page} />
                <ChevronRight size={14} aria-hidden />
              </>
            )}
            <h1>{pageName}</h1>
            <div className="header-tools">
              <LoginTimer me={me} />
              <ThemeSwitch />
            </div>
          </header>
        </div>
        <div className="content">{READY[page]?.({ id, requestId, section, me, inbox }) ?? <p className="muted">준비 중인 화면이에요.</p>}</div>
      </main>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {connecting ? <ConnectPage request={connecting} /> : <LoginGate>{(me) => <App me={me} />}</LoginGate>}
  </StrictMode>,
)
