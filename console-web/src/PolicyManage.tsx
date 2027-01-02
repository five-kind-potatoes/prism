import { Menu, Plus, Search } from 'lucide-react'
import { type KeyboardEvent, type PointerEvent, useRef, useState } from 'react'
import { type Alias, type AppliedPolicy, type CompanyPolicy, consoleApi, type McpPermission, type PolicyKind, type SavedGuardrail, type SavedPolicy, type Team, type TeamUsage } from './consoleApi'
import { type Item, itemOf } from './guardExample'
import { useLoad, Waiting } from './load'
import { can, ifCan } from './login'
import { NoServer } from './CompanyRules'
import { McpPolicyEditor } from './McpPolicyEditor'
import { pageLink } from './menu'
import { AddDialog, SwitchDialog } from './PolicyDialogs'
import { CompanyPage } from './CompanyPage'
import { PolicyEditor } from './PolicyEditor'
import { budgetText, EVERYONE, POLICY_PAGE, settingsOf, shown, targetOf, usableServers } from './policyText'
import { Choice } from './RecordFilters'
import { useToast } from './SecurityDialog'
import { type PickedTeam, TeamButton } from './TeamPicker'

export { POLICY_PAGE }

export type PolicyData = { policies: SavedPolicy[]; applied: AppliedPolicy[]; /** MCP 정책. policies와 applied에는 LLM 정책만 있다 */ mcp: SavedPolicy[]; mcpApplied: AppliedPolicy[]; permissions: McpPermission[]; teams: Team[]; aliases: Alias[]; guards: SavedGuardrail[]; items: Item[]; usage: TeamUsage[]; company: CompanyPolicy }
const load = async (): Promise<PolicyData> => {
  const [policies, applied, mcp, mcpApplied, permissions, teams, aliases, guards, items, usage, company] = await Promise.all([
    consoleApi.policies(),
    consoleApi.appliedPolicies(),
    consoleApi.policies('mcp'),
    consoleApi.appliedPolicies('mcp'),
    ifCan('model.view', consoleApi.mcpPermissions, []),
    consoleApi.teams(),
    consoleApi.aliases(),
    // 가드레일을 고칠 권한이 없으면 이름만 받는다
    can('guardrail.edit') ? consoleApi.guardrails() : consoleApi.policyGuardrails().then((all) => all.map((g) => ({ ...g, version: 0, items: [] }))),
    ifCan('guardrail.edit', consoleApi.guardrailItems, []),
    ifCan('budget.view', consoleApi.usage, []),
    consoleApi.companyPolicy(),
  ])
  return { policies, applied, mcp, mcpApplied, permissions, teams, aliases, guards, items: items.map(itemOf), usage, company }
}

/** 정책 목록. 줄을 누르면 그 정책의 설정이 열린다 */
export function PolicyManage({ id }: { id?: number }) {
  const loaded = useLoad(load, id ?? 0)
  const [toast, setToast] = useToast()
  const { data } = loaded
  const [tab, setTab] = useState(shown.tab)
  const pick = (next: typeof shown.tab) => {
    shown.tab = next
    setTab(next)
  }
  const done = (message: string) => {
    loaded.retry()
    setToast(message)
  }
  const policy = data && [...data.policies, ...data.mcp].find((p) => p.id === id)
  // 목록으로 돌아가면 이 정책이 있는 탭을 연다
  if (policy && (tab !== policy.kind || shown.tab !== policy.kind)) pick(policy.kind)
  const Editor = policy?.kind === 'mcp' ? McpPolicyEditor : PolicyEditor
  return (
    <>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && id === undefined && (
        <>
          <div className="tabs co-tabs" role="group" aria-label="정책 종류">
            <button aria-pressed={tab === 'company'} onClick={() => pick('company')}>
              전사 정책
            </button>
            <button aria-pressed={tab === 'llm'} onClick={() => pick('llm')}>
              LLM 정책
            </button>
            <button aria-pressed={tab === 'mcp'} onClick={() => pick('mcp')}>
              MCP 정책
            </button>
          </div>
          {/* 다른 탭을 보는 동안에도 적용하지 않은 변경이 남게 숨기기만 한다 */}
          <div hidden={tab !== 'company'}>
            <CompanyPage key={loaded.data!.company.version} data={data} onDone={done} />
          </div>
          <div hidden={tab !== 'llm'}>
            <List kind="llm" data={data} onDone={done} />
          </div>
          <div hidden={tab !== 'mcp'}>
            <List kind="mcp" data={data} onDone={done} />
          </div>
        </>
      )}
      {data && id !== undefined && (policy ? <Editor key={`${id}-${policy.version}`} policy={policy} data={data} onDone={done} /> : <p className="notice">삭제된 정책</p>)}
      {toast}
    </>
  )
}

const STATES = ['켜짐', '꺼짐'] as const
const SORTS = ['정한 순서', '이름순', '최근 수정순'] as const
type Group = { team: string | null; policies: SavedPolicy[] }

/** 팀마다 묶는다. 서버가 보낸 순서를 지킨다 */
function groupsOf(policies: SavedPolicy[]): Group[] {
  const groups = new Map<string | null, SavedPolicy[]>()
  for (const policy of policies) groups.set(policy.team, [...(groups.get(policy.team) ?? []), policy])
  return [...groups].map(([team, mine]) => ({ team, policies: mine }))
}
function sortGroups(groups: Group[], sort: string): Group[] {
  if (sort === SORTS[0]) return groups
  const byName = (a: string, b: string) => a.localeCompare(b, 'ko')
  const compare = (a: SavedPolicy, b: SavedPolicy) => Number(a.is_base) - Number(b.is_base) || (sort === SORTS[1] ? byName(a.name, b.name) : Date.parse(b.updated_at) - Date.parse(a.updated_at))
  const latest = (g: Group) => Math.max(...g.policies.map((p) => Date.parse(p.updated_at)))
  // 전 직원은 언제나 맨 위다
  return groups.map((g) => ({ ...g, policies: [...g.policies].sort(compare) })).sort((a, b) => Number(a.team !== null) - Number(b.team !== null) || (sort === SORTS[1] ? byName(a.team ?? '', b.team ?? '') : latest(b) - latest(a)))
}
const moved = <T,>(list: T[], from: number, to: number) => {
  const rest = list.filter((_, i) => i !== from)
  return [...rest.slice(0, to), list[from], ...rest.slice(to)]
}

/** 끌어서 순서를 바꾸는 손잡이. 위아래 화살표 키로도 바꾼다 */
function Grip({ label, drag, index, onMove, onDrop }: { label: string; /** 함께 섞이는 것들의 이름 */ drag: string; index: number; onMove: (from: number, to: number) => void; onDrop: () => void }) {
  const at = useRef<number | null>(null)
  const move = (event: PointerEvent) => {
    if (at.current === null) return
    const over = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>(`[data-drag="${CSS.escape(drag)}"]`)
    const to = over ? Number(over.dataset.index) : at.current
    if (to === at.current) return
    onMove(at.current, to)
    at.current = to
  }
  const end = () => {
    if (at.current === null) return
    at.current = null
    onDrop()
  }
  const press = (event: KeyboardEvent) => {
    const step = { ArrowUp: -1, ArrowDown: 1 }[event.key]
    if (!step) return
    event.preventDefault()
    onMove(index, index + step)
    onDrop()
  }
  return (
    <button
      className="pol-grip"
      aria-label={label}
      title="끌어서 순서 변경"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        at.current = index
      }}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={press}
    >
      <Menu size={18} aria-hidden />
    </button>
  )
}

function List({ kind, data, onDone }: { kind: PolicyKind; data: PolicyData; onDone: (message: string) => void }) {
  const { teams, company, permissions } = data
  const policies = kind === 'mcp' ? data.mcp : data.policies
  const [team, setTeam] = useState<PickedTeam | null>(null)
  const [state, setState] = useState('')
  const [sort, setSort] = useState<string>(SORTS[0])
  const [query, setQuery] = useState('')
  const [isAdding, setIsAdding] = useState(false)
  const [switching, setSwitching] = useState<SavedPolicy | null>(null)
  // 끄는 동안과 저장하는 동안 보일 순서
  const [dragged, setDragged] = useState<Group[] | null>(null)
  const latest = useRef<Group[] | null>(null)
  const canEdit = can('policy.edit')
  const word = query.trim().toLowerCase()
  const isAll = !team && !state && !word
  const isShown = (p: SavedPolicy) => (!team || (p.team !== null && team.names.includes(p.team))) && (!state || p.is_on === (state === STATES[0])) && [p.name, targetOf(p), ...settingsOf(p, usableServers(company.servers, p.team_id, permissions, teams))].some((text) => text.toLowerCase().includes(word))
  const groups = sortGroups(dragged ?? groupsOf(policies.filter(isShown)), sort)
  // 일부만 보일 때 끌면 안 보이는 정책의 순서를 알 수 없다
  const canDrag = canEdit && isAll && sort === SORTS[0]
  const show = (next: Group[]) => {
    latest.current = next
    setDragged(next)
  }
  const moveGroup = (from: number, to: number) => {
    const now = latest.current ?? groups
    if (to >= 1 && to < now.length) show(moved(now, from, to))
  }
  const movePolicy = (name: string | null) => (from: number, to: number) => {
    const now = latest.current ?? groups
    show(now.map((g) => (g.team === name && to >= 0 && to < g.policies.length && !g.policies[to].is_base ? { ...g, policies: moved(g.policies, from, to) } : g)))
  }
  const drop = () => {
    const now = latest.current
    if (!now) return
    consoleApi.orderPolicies(now.flatMap((g) => g.policies.filter((p) => !p.is_base).map(({ id }) => id))).then(
      () => onDone('순서 변경 완료'),
      (reason: Error) => {
        latest.current = null
        setDragged(null)
        onDone(reason.message)
      },
    )
  }
  const about = (p: SavedPolicy) => [...settingsOf(p, usableServers(company.servers, p.team_id, permissions, teams)), ...(kind === 'llm' && p.team_id !== null && can('budget.view') ? [`월 예산 ${budgetText(p, teams)}`] : [])].join(', ') || '없음'
  return (
    <div className="pol">
      <div className="action-filters" role="search">
        <TeamButton picked={team} onPick={setTeam} />
        <Choice name="상태" value={state} options={STATES} onPick={setState} />
        <select aria-label="정렬" value={sort} onChange={(event) => setSort(event.target.value)}>
          {SORTS.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <div className="action-search">
          <Search size={16} aria-hidden />
          <input type="search" aria-label="정책 검색" placeholder={kind === 'mcp' ? '정책, 대상, 도구, 검사' : '정책, 대상, 가드레일, 모델'} value={query} onChange={(event) => setQuery(event.target.value)} />
        </div>
        {canEdit && (
          <button className="primary" onClick={() => setIsAdding(true)}>
            <Plus size={16} aria-hidden /> 새 정책
          </button>
        )}
      </div>
      {kind === 'mcp' && !company.servers.length && (
        <section className="card">
          <NoServer />
        </section>
      )}
      {groups.length === 0 && <p className="card muted home-empty">조회 결과 없음</p>}
      {groups.map((group, g) => {
        const name = group.team ?? EVERYONE
        return (
          <section key={name} className="pol-group" aria-label={`${name} 정책`} {...(group.team !== null && { 'data-drag': 'team', 'data-index': g })}>
            <div className="pol-team">
              {canDrag && group.team !== null && groups.length > 2 && <Grip label={`${name} 순서 변경`} drag="team" index={g} onMove={moveGroup} onDrop={drop} />}
              <h2>{name}</h2>
            </div>
            <ul className="card">
              {group.policies.map((p, i) => (
                <li key={p.id} {...(!p.is_base && { 'data-drag': `in-${name}`, 'data-index': i })}>
                  <span className="pol-handle">{canDrag && !p.is_base && group.policies.filter((one) => !one.is_base).length > 1 && <Grip label={`${p.name} 순서 변경`} drag={`in-${name}`} index={i} onMove={movePolicy(group.team)} onDrop={drop} />}</span>
                  <a href={pageLink(POLICY_PAGE, p.id)}>
                    <span>
                      <b>{p.name}</b>
                      {p.is_first && <span className="pol-tag">모든 팀에 우선 적용</span>}
                    </span>
                    <span>
                      <span className="muted">{p.is_base ? '주요 설정' : '따로 정한 설정'}</span>
                      <span className="pol-about">{about(p)}</span>
                    </span>
                  </a>
                  {canEdit && !p.is_base ? (
                    <button className="pol-switch" role="switch" aria-checked={p.is_on} aria-label={`${p.name} 사용`} onClick={() => setSwitching(p)}>
                      {p.is_on ? '켜짐' : '꺼짐'} <i aria-hidden />
                    </button>
                  ) : (
                    <b className={p.is_on ? 'pol-on' : 'muted'}>{p.is_base ? '항상 켜짐' : p.is_on ? '켜짐' : '꺼짐'}</b>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )
      })}
      {isAdding && <AddDialog kind={kind} teams={teams} onClose={() => setIsAdding(false)} />}
      {switching && (
        <SwitchDialog
          policy={switching}
          policies={policies}
          onClose={() => setSwitching(null)}
          onDone={(message) => {
            setSwitching(null)
            latest.current = null
            setDragged(null)
            onDone(message)
          }}
        />
      )}
    </div>
  )
}
