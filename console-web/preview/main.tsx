import '../src/style.css'
import './mock.css'
import { Building2, ChartColumn, ChevronRight, Cpu, FileClock, House, Menu, Plus, Route, Scale, Search, ShieldCheck, User, Wallet } from 'lucide-react'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { MENU } from '../src/menu'
import { ApplyDialog } from '../src/PolicyDialogs'
import { Choice } from '../src/RecordFilters'
import { useToast } from '../src/SecurityDialog'
import { type Column, SortTable } from '../src/SortTable'
import { type PickedTeam, TeamButton } from '../src/TeamPicker'
import { CompanyPage, GAP_COLUMNS } from './company'
import { ConsentPage, Employee } from './consent'
import { addedText, ALL_TOOLS, decides, type Edit, exceptionsOf, gapsOf, guardNames, LEAVES, lineOf, type Llm, type Mcp, MODELS, nameOf, READ_TOOLS, REQUESTS, routeText, START, type State, TEAMS, usd } from './data'
import { LlmEditor, McpEditor } from './editor'

export type Page = { state: State; update: (change: (s: State) => State, log: { what: string; text: string; why: string }) => void; toast: (message: string) => void }
const MENUS = [
  { name: '정책총괄', to: 'home' },
  { name: '정책관리', to: 'company' },
]
const TABS: Record<string, string> = { company: '전사 정책', llm: 'LLM 정책', mcp: 'MCP 정책' }
const ICONS = [House, User, Wallet, Building2, Cpu, Route, FileClock, ShieldCheck, Scale, ChartColumn]
const toolText = (all: string[], tools = all.filter((k) => ALL_TOOLS.includes(k))) => (tools.length === ALL_TOOLS.length ? '전체' : tools.length === READ_TOOLS.length && tools.every((k) => READ_TOOLS.includes(k)) ? '읽기만' : `${tools.length}개`)

const llmText = (p: Llm) => [p.guards?.length && `검사 항목 ${guardNames(p.guards)} 더함`, p.route && `라우팅 ${routeText(p.route)}`, p.models && (p.models.length === MODELS.length ? '허용된 모델 전체' : `모델 ${p.models.join(', ')}`)].filter(Boolean).join(', ') || '없음'
const mcpText = (p: Mcp) => [p.tools && `도구 ${toolText(p.tools)}`, p.input?.length && `입력 검사 ${guardNames(p.input)} 더함`, p.output?.length && `결과 검사 ${guardNames(p.output)} 더함`].filter(Boolean).join(', ') || '없음'

function List({ kind, state, update, toast }: Page & { kind: 'llm' | 'mcp' }) {
  const [team, setTeam] = useState<PickedTeam | null>(null)
  const [on, setOn] = useState('')
  const [query, setQuery] = useState('')
  const all = state[kind] as (Llm | Mcp)[]
  const about = (p: Llm | Mcp) => (kind === 'llm' ? llmText(p as Llm) : mcpText(p as Mcp)) + (kind === 'llm' && p.team !== null ? `, 월 예산 ${usd(state.budgets[p.team].now)}` : '')
  const gaps = gapsOf(state)
  const shown = all.filter((p) => (!team || team.names.includes(nameOf(p.team))) && (!on || p.isOn === (on === '켜짐')) && [p.name, nameOf(p.team), about(p)].some((t) => t.toLowerCase().includes(query.trim().toLowerCase())))
  const groups = [...new Set(shown.map((p) => p.team))].map((id) => ({ id, policies: shown.filter((p) => p.team === id) })).sort((a, b) => Number(a.id !== null) - Number(b.id !== null))
  const [flipping, setFlipping] = useState<Llm | Mcp | null>(null)
  const flip = (p: Llm | Mcp, why: string) => {
    update((s) => ({ ...s, [kind]: (s[kind] as (Llm | Mcp)[]).map((o) => (o.id === p.id ? { ...o, isOn: !o.isOn } : !p.isOn && !o.isBase && o.team === p.team ? { ...o, isOn: false } : o)) }), { what: p.name, text: p.isOn ? '끄기' : '켜기', why })
    toast(`${p.name} ${p.isOn ? '꺼짐' : '켜짐'}`)
  }
  const add = () => {
    const id = `new${all.length}`
    const common = { id, name: `새 정책 ${all.length}`, team: null, isOn: false, edit: { by: '관리자', at: '방금', why: '새로 만듦' } as Edit }
    update((s) => (kind === 'llm' ? { ...s, llm: [{ ...common, guards: null, route: null, models: null }, ...s.llm] } : { ...s, mcp: [{ ...common, tools: null, input: null, output: null }, ...s.mcp] }), { what: common.name, text: '새로 만듦', why: '' })
    location.hash = `${kind}-${id}`
  }
  return (
    <div className="pol">
      <div className="action-filters" role="search">
        <TeamButton picked={team} onPick={setTeam} teams={TEAMS} />
        <Choice name="상태" value={on} options={['켜짐', '꺼짐']} onPick={setOn} />
        <div className="action-search">
          <Search size={16} aria-hidden />
          <input type="search" aria-label="정책 검색" placeholder={kind === 'llm' ? '정책, 대상, 검사 항목, 모델' : '정책, 대상, 도구, 검사'} value={query} onChange={(event) => setQuery(event.target.value)} />
        </div>
        <button className="primary" onClick={add}>
          <Plus size={16} aria-hidden /> 새 정책
        </button>
      </div>
      {groups.length === 0 && <p className="card muted home-empty">조회 결과 없음</p>}
      {groups.map((group) => (
        <section key={group.id ?? 0} className="pol-group" aria-label={`${nameOf(group.id)} 정책`}>
          <div className="pol-team">
            <h2>{nameOf(group.id)}</h2>
          </div>
          <ul className="card">
            {group.policies.map((p) => {
              const mine = gaps.filter((g) => g.to === `#${kind}-${p.id}`)
              const money = kind === 'llm' && p.team !== null ? gaps.find((g) => g.kind === '예산' && g.teamIds.includes(p.team!)) : undefined
              return (
                <li key={p.id}>
                  <span className="co-pad" />
                  <a href={`#${kind}-${p.id}`}>
                    <span>
                      <b>{p.name}</b>
                      {p.isFirst && <span className="pol-tag">모든 팀에 우선 적용</span>}
                    </span>
                    <span>
                      <span className="muted">{p.isBase ? '주요 설정' : '따로 정한 설정'}</span>
                      <span className="pol-about">{about(p)}</span>
                      {(mine.length > 0 || money) && (
                        <span className="co-now">
                          {[...mine.map((g) => `${g.base} ${g.now}`), ...(money ? [`예산 연동 값과 다름`] : [])].join(', ')}
                        </span>
                      )}
                    </span>
                  </a>
                  {p.isBase ? (
                    <b className="pol-on">항상 켜짐</b>
                  ) : (
                    <button className="pol-switch" role="switch" aria-checked={p.isOn} aria-label={`${p.name} 사용`} onClick={() => setFlipping(p)}>
                      {p.isOn ? '켜짐' : '꺼짐'} <i aria-hidden />
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      ))}
      {flipping && (
        <ApplyDialog
          policy={flipping.name}
          changes={[flipping.isOn ? '끄기' : '켜기']}
          warnings={[]}
          onClose={() => setFlipping(null)}
          onApply={async (why) => {
            setFlipping(null)
            flip(flipping, why)
          }}
        />
      )}
    </div>
  )
}

/** '12. 30. 16:40'을 견줄 수 있는 수로 바꾼다. 예시 날짜는 12월과 1월뿐이다 */
const whenOf = (at: string) => {
  const [month, day, hour, minute] = at.match(/\d+/g)!.map(Number)
  return (((month === 12 ? 0 : 31) + day) * 24 + hour) * 60 + minute
}

type TeamRow = { id: number; team: string; llm: string; guard: string; route: string; money: number; mcp: string; tools: string }
const TEAM_COLUMNS: Column<TeamRow>[] = [
  { name: '부서', value: (r) => r.team, show: (r) => <b>{r.team}</b> },
  { name: 'LLM 정책', value: (r) => r.llm, show: (r) => <span className="two-lines">{r.llm}</span> },
  { name: '검사 항목', value: (r) => r.guard, show: (r) => <span className="two-lines">{r.guard}</span> },
  { name: '라우팅', size: 'c-why', value: (r) => r.route, show: (r) => <span className="two-lines">{r.route}</span> },
  { name: '월 예산', size: 'c-money', value: (r) => r.money, show: (r) => usd(r.money) },
  { name: 'MCP 정책', value: (r) => r.mcp, show: (r) => <span className="two-lines">{r.mcp}</span> },
  { name: '도구', size: 'c-money', value: (r) => r.tools, show: (r) => r.tools },
]
function Home({ state }: Page) {
  const [team, setTeam] = useState<PickedTeam | null>(null)
  const [kind, setKind] = useState('')
  const [query, setQuery] = useState('')
  const c = state.company
  const gaps = gapsOf(state)
  const shown = gaps.filter((g) => (!team || team.names.includes(g.team)) && (!kind || g.kind === kind) && [g.team, g.what, g.now, g.edit.by, g.edit.why].some((t) => t.toLowerCase().includes(query.trim().toLowerCase())))
  const rows = LEAVES.map(({ id, name }): TeamRow => {
    const [l, m] = [lineOf(state.llm, id), lineOf(state.mcp, id)]
    return { id, team: name, llm: l.map((p) => p.name).join(' → '), guard: [addedText(c, decides(l, 'guards').guards!), ...exceptionsOf(state, id).map((e) => `${guardNames([e.guard])} 예외`)].join(', '), route: routeText(decides(l, 'route').route!), money: state.budgets[id].now, mcp: m.map((p) => p.name).join(' → '), tools: toolText(decides(m, 'tools').tools!.filter((k) => c.tools.includes(k))) }
  })
  const facts = [
    ['전자결재', c.approval === 'off' ? '사용 안 함' : c.routed.length === REQUESTS.length ? '사용' : `${REQUESTS.filter((r) => c.routed.includes(r.id)).map((r) => r.name).join(', ')}만 사용`],
    ['프롬프트 저장', { none: '저장 안 함', rewritten: '바꿔 쓴 문장만', raw: '원문' }[c.prompt]],
    ['예산 수정', c.budget === 'lock' ? '연동 값 고정' : '관리자 허용'],
    ['조직 수정', c.org === 'lock' ? '연동 값 고정' : '관리자 허용'],
  ]
  return (
    <div className="pol">
      <dl className="card summary co-summary">
        {facts.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>
              <a href="#company">{value}</a>
            </dd>
          </div>
        ))}
      </dl>
      <section className="card">
        <div className="card-head">
          <h2>
            연동 값·회사 기준과 다른 곳 <span className="muted">{gaps.length}</span>
          </h2>
        </div>
        <div className="action-filters" role="search">
          <TeamButton picked={team} onPick={setTeam} teams={TEAMS} />
          <Choice name="분류" value={kind} options={['예산', '보안', '조직']} onPick={setKind} />
          <div className="action-search">
            <Search size={16} aria-hidden />
            <input type="search" aria-label="다른 곳 검색" placeholder="부서, 항목, 이름, 사유" value={query} onChange={(event) => setQuery(event.target.value)} />
          </div>
        </div>
        <div className="co-gaps" tabIndex={0} role="region" aria-label="다른 곳 목록">
          {shown.length ? <SortTable rows={shown} columns={GAP_COLUMNS} keyOf={(g) => g.key} onPick={(g) => (location.hash = g.to)} /> : <p className="muted home-empty">{gaps.length ? '조회 결과 없음' : '모두 같음'}</p>}
        </div>
      </section>
      <section className="card">
        <div className="card-head">
          <h2>지금 부서마다 적용되는 정책</h2>
        </div>
        <SortTable rows={rows} columns={TEAM_COLUMNS} keyOf={(r) => String(r.id)} />
      </section>
      <section className="card">
        <div className="card-head">
          <h2>바뀐 기록</h2>
        </div>
        <div className="co-log" tabIndex={0} role="region" aria-label="바뀐 기록 목록">
          <ul className="rows">
            {[...state.changes, ...[...state.llm, ...state.mcp].filter((p) => p.edit.at !== '방금').map((p, i) => ({ ...p.edit, id: -i - 1, what: p.name, text: '정책 수정' })).sort((a, b) => whenOf(b.at) - whenOf(a.at))].map((e) => (
              <li key={e.id}>
                <div className="row">
                  <b>{e.what}</b>
                  <span className="muted">{e.at}</span>
                </div>
                <span>{[e.text, e.by, e.why].filter(Boolean).join(', ')}</span>
              </li>
            ))}
          </ul>
        </div>
      </section>
    </div>
  )
}

const pageOf = () => location.hash.slice(1) || 'home'
function App({ first }: { first: State }) {
  const [hash, setHash] = useState(pageOf)
  const [state, setState] = useState(first)
  const [isOpen, setIsOpen] = useState(false)
  const [toastArea, toast] = useToast()
  useEffect(() => {
    const move = () => {
      setHash(pageOf())
      setIsOpen(false)
      scrollTo(0, 0)
    }
    addEventListener('hashchange', move)
    return () => removeEventListener('hashchange', move)
  }, [])
  hot?.snapshot(() => state)
  const kind = hash.split('-')[0]
  const name = TABS[kind] || kind === 'consent' ? kind : 'home'
  const tab = name === 'consent' ? 'company' : name
  // 탭을 옮겨도 고치던 내용이 남도록, 탭마다 마지막으로 연 화면을 숨겨 둔다
  const [opened, setOpened] = useState<Record<string, string>>({ company: 'company', llm: 'llm', mcp: 'mcp' })
  if (opened[tab] && opened[tab] !== hash) setOpened({ ...opened, [tab]: hash })
  const idOf = (key: string) => opened[key].slice(key.length + 1)
  const page: Page = {
    state,
    toast,
    update: (change, log) => setState((s) => ({ ...change(s), changes: [{ id: s.changes.length + 1, by: '관리자', at: '방금', ...log }, ...s.changes] })),
  }
  const llm = state.llm.find((p) => p.id === idOf('llm'))
  const mcp = state.mcp.find((p) => p.id === idOf('mcp'))
  if (kind === 'employee') return <Employee state={state} setConsent={(consent) => setState((s) => ({ ...s, consent }))} />
  return (
    <div className="layout">
      <aside className={isOpen ? 'open' : ''}>
        <div className="brand">
          <div className="logo">Prism</div>
          <span className="tag">정책 시안</span>
          <button className="icon menu-button" aria-label="메뉴" aria-expanded={isOpen} onClick={() => setIsOpen(!isOpen)}>
            <Menu size={20} aria-hidden />
          </button>
        </div>
        <nav>
          {MENU.map((menu, i) => {
            const Icon = ICONS[i]
            return menu.name === '정책' ? (
              <details key={menu.name} open>
                <summary>
                  <Icon size={17} aria-hidden />
                  <span>{menu.name}</span>
                </summary>
                {MENUS.map(({ name: label, to }) => (
                  <div key={to} className="nav-row">
                    <a href={`#${to}`} aria-current={(name === 'home') === (to === 'home') ? 'page' : undefined}>
                      <span>{label}</span>
                    </a>
                  </div>
                ))}
              </details>
            ) : (
              <div key={menu.name} className="co-off">
                <Icon size={17} aria-hidden />
                <span>{menu.name}</span>
              </div>
            )
          })}
        </nav>
        <div className="login">
          <span className="avatar">관</span>
          <div>
            <b>관리자</b>
            <div>값은 모두 예시</div>
          </div>
        </div>
      </aside>
      <main>
        <header>
          <Scale size={18} aria-hidden />
          <span className="muted co-path">정책</span>
          <ChevronRight className="co-path" size={14} aria-hidden />
          <h1>{name === 'home' ? '정책총괄' : '정책관리'}</h1>
        </header>
        <div className="content">
          {name === 'home' && <Home {...page} />}
          {name !== 'home' && (
            <div className="tabs co-tabs" role="group" aria-label="정책 종류">
                {Object.entries(TABS).map(([key, label]) => (
                  <button key={key} aria-pressed={tab === key} onClick={() => (location.hash = tab === key ? key : opened[key])}>
                    {label}
                  </button>
                ))}
            </div>
          )}
          {name === 'consent' && <ConsentPage {...page} />}
          <div hidden={name !== 'company'}>
            <CompanyPage key={JSON.stringify(state.company)} {...page} />
          </div>
          <div hidden={name !== 'llm'}>{llm ? <LlmEditor key={JSON.stringify([llm, state.budgets])} {...page} policy={llm} /> : <List kind="llm" {...page} />}</div>
          <div hidden={name !== 'mcp'}>{mcp ? <McpEditor key={JSON.stringify(mcp)} {...page} policy={mcp} /> : <List kind="mcp" {...page} />}</div>
        </div>
      </main>
      {toastArea}
    </div>
  )
}

type Hot = { snapshot: (take: () => unknown) => void; ready?: (start: (data: unknown) => void) => void; data?: unknown }
const hot = (window as { claude?: { hot?: Hot } }).claude?.hot
// 페이지가 새로 올라와도 바꾸던 값을 잃지 않게 한다
const start = (data: unknown) => createRoot(document.getElementById('root')!).render(<App first={(data as State | null)?.company?.rewrittenDays ? (data as State) : START} />)
if (hot?.ready) hot.ready(start)
else start(hot?.data)
