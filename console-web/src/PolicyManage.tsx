import { ChevronLeft, Plus, Search, Trash2 } from 'lucide-react'
import { type FormEvent, type ReactNode, useState } from 'react'
import { LimitForm, ON_LIMIT, TeamLimitDialog } from './BudgetDialogs'
import { budgetOf, toOrg } from './budgetMath'
import { type Alias, type AppliedPolicy, consoleApi, type PolicyBody, type PolicyMode, type SavedGuardrail, type SavedPolicy, type Team, type TeamUsage } from './consoleApi'
import { dollars } from './format'
import { DeleteDialog, Dialog, TryCard } from './GuardDialogs'
import { type Item, itemOf, type Member, sampleOf } from './guardExample'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can, ifCan } from './login'
import { pageLink } from './menu'
import { inTree } from './orgTree'
import { aliasText, budgetText, EVERYONE, FOLLOW, guardText, POLICY_PAGE, targetOf } from './policyText'
import { State, teamColumn, timeColumn } from './RecordCells'
import { Choice, useRowsThatFit } from './RecordFilters'
import { tierOf } from './RouteLogPage'
import { useToast } from './SecurityDialog'
import { type Column, SortTable } from './SortTable'
import { type PickedTeam, TeamButton } from './TeamPicker'

export { POLICY_PAGE }

type Data = { policies: SavedPolicy[]; applied: AppliedPolicy[]; teams: Team[]; aliases: Alias[]; guards: SavedGuardrail[]; items: Item[]; usage: TeamUsage[] }
const load = async (): Promise<Data> => {
  const [policies, applied, teams, aliases, guards, items, usage] = await Promise.all([
    consoleApi.policies(),
    consoleApi.appliedPolicies(),
    consoleApi.teams(),
    consoleApi.aliases(),
    // 가드레일을 고칠 권한이 없으면 이름만 받는다
    can('guardrail.edit') ? consoleApi.guardrails() : consoleApi.policyGuardrails().then((all) => all.map((g) => ({ ...g, version: 0, items: [] }))),
    ifCan('guardrail.edit', consoleApi.guardrailItems, []),
    ifCan('budget.view', consoleApi.usage, []),
  ])
  return { policies, applied, teams, aliases, guards, items: items.map(itemOf), usage }
}

/** 정책 목록. 줄을 누르면 그 정책의 설정이 열린다 */
export function PolicyManage({ id }: { id?: number }) {
  const loaded = useLoad(load, id ?? 0)
  const [toast, setToast] = useToast()
  const { data } = loaded
  const done = (message: string) => {
    loaded.retry()
    setToast(message)
  }
  const policy = data?.policies.find((p) => p.id === id)
  return (
    <>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && id === undefined && <List data={data} onDone={done} />}
      {data && id !== undefined && (policy ? <Editor key={`${id}-${policy.version}`} policy={policy} data={data} onDone={done} onBudget={loaded.retry} /> : <p className="notice">삭제된 정책</p>)}
      {toast}
    </>
  )
}

const STATES = ['사용 중', '꺼짐'] as const
const stateOf = ({ is_on }: SavedPolicy) => STATES[is_on ? 0 : 1]

function List({ data, onDone }: { data: Data; onDone: (message: string) => void }) {
  const { policies, teams } = data
  const [team, setTeam] = useState<PickedTeam | null>(null)
  const [state, setState] = useState('')
  const [query, setQuery] = useState('')
  const [isAdding, setIsAdding] = useState(false)
  const [switching, setSwitching] = useState<SavedPolicy | null>(null)
  const [pageSize, list] = useRowsThatFit()
  const canEdit = can('policy.edit')
  const word = query.trim().toLowerCase()
  const rows = policies.filter((p) => (!team || (p.team !== null && team.names.includes(p.team))) && (!state || stateOf(p) === state) && [p.name, targetOf(p), guardText(p), aliasText(p)].some((text) => text.toLowerCase().includes(word)))
  const columns: Column<SavedPolicy>[] = [
    {
      name: '정책 이름',
      size: 'c-policy',
      value: (p) => p.name,
      show: (p) => (
        <>
          <b>{p.name}</b>
          {p.is_first && <span className="tag">우선 적용</span>}
        </>
      ),
    },
    { ...teamColumn(targetOf), name: '적용 대상' },
    { name: '가드레일', value: guardText, show: (p) => <span className="two-lines">{guardText(p)}</span> },
    { name: '사용 모델', value: aliasText, show: (p) => <span className="two-lines">{aliasText(p)}</span> },
    ...(can('budget.view') ? [{ name: '월 예산', size: 'c-budget', value: (p: SavedPolicy) => Number(budgetText(p, teams).replace(/[^\d.]/g, '')), show: (p: SavedPolicy) => budgetText(p, teams) }] : []),
    timeColumn((p) => p.updated_at, '수정 시각'),
    {
      name: '사용',
      size: 'c-switch',
      value: stateOf,
      show: (p) =>
        canEdit && !p.is_base ? (
          <button
            className="policy-switch"
            role="switch"
            aria-checked={p.is_on}
            aria-label={`${p.name} 사용`}
            onClick={(event) => {
              event.stopPropagation()
              setSwitching(p)
            }}
          >
            <i aria-hidden /> {p.is_on ? '켜짐' : '꺼짐'}
          </button>
        ) : (
          <State tone={p.is_on ? 'good' : 'plain'}>{p.is_base ? '항상 켜짐' : stateOf(p)}</State>
        ),
    },
  ]
  return (
    <section className="card">
      <div className="action-filters" role="search">
        <TeamButton picked={team} onPick={setTeam} />
        <Choice name="상태" value={state} options={STATES} onPick={setState} />
        <div className="action-search">
          <Search size={16} aria-hidden />
          <input type="search" aria-label="정책 검색" placeholder="정책, 대상, 가드레일, 모델" value={query} onChange={(event) => setQuery(event.target.value)} />
        </div>
        {canEdit && (
          <button className="primary" onClick={() => setIsAdding(true)}>
            <Plus size={16} aria-hidden /> 정책 추가
          </button>
        )}
      </div>
      <div ref={list} className="action-list by-policy">
        {rows.length === 0 ? <p className="muted home-empty">조회 결과 없음</p> : <SortTable rows={rows} columns={columns} keyOf={(p) => String(p.id)} pageSize={pageSize} search={`${team?.name}/${state}/${word}`} onPick={(p) => location.assign(pageLink(POLICY_PAGE, p.id))} />}
      </div>
      {isAdding && <AddDialog teams={teams} onClose={() => setIsAdding(false)} />}
      {switching && (
        <SwitchDialog
          policy={switching}
          policies={policies}
          onClose={() => setSwitching(null)}
          onDone={(message) => {
            setSwitching(null)
            onDone(message)
          }}
        />
      )}
    </section>
  )
}

/** 적용할 팀을 고르는 칸. 조직도 순서로 보인다 */
function TargetSelect({ teams, value, disabled, onPick }: { teams: Team[]; value: number | null; disabled?: boolean; onPick: (id: number | null) => void }) {
  return (
    <select aria-label="적용 대상" value={value ?? ''} disabled={disabled} onChange={(event) => onPick(event.target.value ? Number(event.target.value) : null)}>
      <option value="">{EVERYONE}</option>
      {inTree(teams).map(({ team, depth }) => (
        <option key={team.id} value={team.id}>
          {'\u00a0'.repeat(depth * 3)}
          {team.name}
        </option>
      ))}
    </select>
  )
}

const Failure = ({ error }: { error: string }) =>
  error && (
    <p role="alert" className="notice danger">
      {error}
    </p>
  )

/** 이름과 대상만 정해 꺼진 채로 만들고, 나머지는 설정 화면에서 정한다 */
function AddDialog({ teams, onClose }: { teams: Team[]; onClose: () => void }) {
  const [name, setName] = useState('')
  const [target, setTarget] = useState<number | null>(null)
  const { isSending, error, setError, send } = useSend()
  function add(event: FormEvent) {
    event.preventDefault()
    if (!name.trim()) return setError('이름 입력 필요')
    void send(async () => {
      const { id } = await consoleApi.createPolicy({ name: name.trim(), team_id: target, is_first: false, guard_mode: 'follow', guardrail_ids: [], alias_mode: 'follow', aliases: [] })
      location.assign(pageLink(POLICY_PAGE, id))
    })
  }
  return (
    <Dialog title="정책 추가" onClose={onClose}>
      <form className="rail-form" onSubmit={add} onChange={() => setError('')}>
        <label>
          정책 이름
          <input autoFocus maxLength={20} value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label>
          적용 대상
          <TargetSelect teams={teams} value={target} onPick={setTarget} />
        </label>
        <Failure error={error} />
        <div className="security-actions">
          <button type="button" onClick={onClose}>
            취소
          </button>
          <button className="primary" disabled={isSending}>
            추가
          </button>
        </div>
      </form>
    </Dialog>
  )
}

/** 켜면 같은 대상에 켜져 있던 정책이 꺼지므로 먼저 알린다 */
function SwitchDialog({ policy, policies, onClose, onDone }: { policy: SavedPolicy; policies: SavedPolicy[]; onClose: () => void; onDone: (message: string) => void }) {
  const [why, setWhy] = useState('')
  const { isSending, error, setError, send } = useSend()
  const verb = policy.is_on ? '끄기' : '켜기'
  const old = policies.find((p) => p.is_on && !p.is_base && p.id !== policy.id && p.team_id === policy.team_id)
  function change(event: FormEvent) {
    event.preventDefault()
    if (!why.trim()) return setError('사유 입력 필요')
    void send(async () => {
      await consoleApi.switchPolicy(policy, !policy.is_on, why.trim())
      onDone(`${policy.name} ${verb} 완료`)
    })
  }
  return (
    <Dialog title={`${policy.name} ${verb}`} onClose={onClose}>
      <form className="rail-form" onSubmit={change}>
        <div className="rail-warn">
          <p>적용 대상: {targetOf(policy)}</p>
          {!policy.is_on && old && <p>사용 중인 "{old.name}" 꺼짐</p>}
        </div>
        <label>
          사유
          <input
            autoFocus
            maxLength={100}
            value={why}
            onChange={(event) => {
              setError('')
              setWhy(event.target.value)
            }}
          />
        </label>
        <Failure error={error} />
        <div className="security-actions">
          <button type="button" onClick={onClose}>
            취소
          </button>
          <button className="primary" disabled={isSending}>
            {verb}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

const bodyOf = (p: SavedPolicy): PolicyBody => ({ name: p.name, team_id: p.team_id, is_first: p.is_first, guard_mode: p.guard_mode, guardrail_ids: p.guardrails.map(({ id }) => id), alias_mode: p.alias_mode, aliases: p.aliases })
const toggle = <T,>(list: T[], value: T, isOn: boolean) => (isOn ? [...list, value] : list.filter((other) => other !== value))
const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((value) => b.includes(value))
const STRENGTH = ['block', 'mask', 'log']

/** 고른 가드레일에 담긴 검사 대상. 게이트웨이처럼 여러 곳에 있으면 가장 강한 처리를 쓴다 */
function membersOf(guards: SavedGuardrail[], items: Item[]): Member[] {
  const picked = guards.flatMap((g) => g.items)
  return items.flatMap((item) => {
    const [first] = picked.filter(({ id }) => id === item.id).sort((a, b) => STRENGTH.indexOf(a.action) - STRENGTH.indexOf(b.action))
    return first ? [{ ...item, act: first.action }] : []
  })
}

/** 설정 하나를 담는 칸. 기본 정책과 다르면 표시한다 */
function Block({ title, isChanged, children }: { title: string; isChanged?: boolean; children: ReactNode }) {
  return (
    <section className="card policy-block">
      <div className="card-head">
        <h2>{title}</h2>
        {isChanged && <b className="policy-changed">기본 정책과 다름</b>}
      </div>
      {children}
    </section>
  )
}

/** 따름, 전체, 직접 선택 중 하나를 고르고, 직접 선택이면 아래 목록에서 고른다 */
function Chooser({ name, mode, hasFollow, follow, options, disabled, onMode }: { name: string; mode: PolicyMode; hasFollow: boolean; /** 따르게 될 정책의 이름 */ follow: string; options: { key: string | number; label: string; note: string; isOn: boolean; onPick: (isOn: boolean) => void }[]; disabled: boolean; onMode: (mode: PolicyMode) => void }) {
  const modes: [PolicyMode, string][] = [...(hasFollow ? [['follow', `${FOLLOW} (${follow})`] as [PolicyMode, string]] : []), ['all', '전체'], ['chosen', '직접 선택']]
  return (
    <fieldset className="policy-chooser" disabled={disabled}>
      <legend className="sr-only">{name}</legend>
      <div className="policy-modes">
        {modes.map(([value, label]) => (
          <label key={value}>
            <input type="radio" name={name} checked={mode === value} onChange={() => onMode(value)} />
            {label}
          </label>
        ))}
      </div>
      <ul className="rows policy-picks" tabIndex={0} aria-label={`${name} 목록`}>
        {options.map(({ key, label, note, isOn, onPick }) => (
          <li key={key}>
            <label>
              <input type="checkbox" disabled={mode !== 'chosen'} checked={isOn} onChange={(event) => onPick(event.target.checked)} />
              <b>{label}</b>
              <span className="muted">{note}</span>
            </label>
          </li>
        ))}
        {options.length === 0 && <li className="muted">등록된 {name} 없음</li>}
      </ul>
    </fieldset>
  )
}

const FAST = 'prism-fast'
const SMART = 'prism-smart'
/** prism-auto로 부르면 어느 모델이 답하는지. 게이트웨이의 chooseAllowed와 같다 */
function autoText(allows: (alias: string) => boolean): string {
  if (allows(FAST) && allows(SMART)) return `${tierOf(FAST)}·${tierOf(SMART)} 중 자동 선택`
  return allows(FAST) ? `${tierOf(FAST)}만` : allows(SMART) ? `${tierOf(SMART)}만` : '사용 불가'
}

function Editor({ policy, data, onDone, onBudget }: { policy: SavedPolicy; data: Data; onDone: (message: string) => void; onBudget: () => void }) {
  const { policies, applied, teams, aliases, guards, items } = data
  const [draft, setDraft] = useState(() => bodyOf(policy))
  const [why, setWhy] = useState('')
  const [sentence, setSentence] = useState<string | null>(null)
  const [dialog, setDialog] = useState<'delete' | 'switch' | null>(null)
  const { isSending, error, setError, send } = useSend()
  const canEdit = can('policy.edit')
  const change = (more: Partial<PolicyBody>) => {
    setError('')
    setDraft({ ...draft, ...more })
  }
  const base = policies.find((p) => p.is_base)!
  // 이 정책에서 정하지 않은 설정을 대신 정하는 정책. 순서는 서버가 정한 그대로 쓴다
  const next = (setting: 'guard_mode' | 'alias_mode') => {
    const line = applied.find((a) => a.team_id === draft.team_id)?.policy_ids ?? []
    // 켜면 꺼질 같은 대상의 정책은 건너뛴다
    return line.flatMap((id) => policies.filter((p) => p.id === id)).find((p) => p.id !== policy.id && p[setting] !== 'follow' && (p.is_base || p.team_id !== draft.team_id)) ?? base
  }
  const [nextGuard, nextAlias] = [next('guard_mode'), next('alias_mode')]
  const guard = draft.guard_mode === 'follow' ? bodyOf(nextGuard) : draft
  const alias = draft.alias_mode === 'follow' ? bodyOf(nextAlias) : draft
  const usedGuards = guards.filter((g) => guard.guard_mode === 'all' || guard.guardrail_ids.includes(g.id))
  const allows = (name: string) => alias.alias_mode === 'all' || alias.aliases.includes(name)
  const members = membersOf(usedGuards, items)
  const before = bodyOf(policy)
  const changes = [
    draft.name.trim() !== before.name && '이름',
    draft.team_id !== before.team_id && '적용 대상',
    draft.is_first !== before.is_first && '우선 적용',
    (draft.guard_mode !== before.guard_mode || !same(draft.guardrail_ids, before.guardrail_ids)) && '가드레일',
    (draft.alias_mode !== before.alias_mode || !same(draft.aliases, before.aliases)) && '사용 모델',
  ].filter(Boolean)
  function save(event: FormEvent) {
    event.preventDefault()
    if (!draft.name.trim()) return setError('정책 이름 입력 필요')
    if (draft.guard_mode === 'chosen' && !draft.guardrail_ids.length) return setError('가드레일 1개 이상 선택 필요')
    if (draft.alias_mode === 'chosen' && !draft.aliases.length) return setError('사용 모델 1개 이상 선택 필요')
    if (!why.trim()) return setError('사유 입력 필요')
    void send(async () => {
      await consoleApi.savePolicy(policy, { ...draft, name: draft.name.trim() }, why.trim())
      onDone('저장 완료 · 작업 기록에 저장')
    })
  }
  const moved = policy.is_on && draft.team_id !== policy.team_id ? policies.find((p) => p.is_on && !p.is_base && p.id !== policy.id && p.team_id === draft.team_id) : undefined
  return (
    <>
      <div className="policy-top">
        <a className="back-link" href={pageLink(POLICY_PAGE)}>
          <ChevronLeft size={16} aria-hidden /> 정책 목록
        </a>
        <div>
          {canEdit && !policy.is_base ? (
            <>
              <button className="policy-switch" role="switch" aria-checked={policy.is_on} aria-label={`${policy.name} 사용`} onClick={() => setDialog('switch')}>
                <i aria-hidden /> {policy.is_on ? '켜짐' : '꺼짐'}
              </button>
              <button className="icon" aria-label="정책 삭제" title={policy.is_on ? '끈 뒤 삭제 가능' : '정책 삭제'} disabled={policy.is_on} onClick={() => setDialog('delete')}>
                <Trash2 size={16} aria-hidden />
              </button>
            </>
          ) : (
            <State tone={policy.is_on ? 'good' : 'plain'}>{policy.is_base ? '항상 켜짐' : stateOf(policy)}</State>
          )}
        </div>
      </div>
      <div className="policy-edit">
        <div className="policy-blocks">
          <Block title="적용 대상">
            <fieldset className="policy-target" disabled={!canEdit}>
              <label>
                정책 이름
                <input maxLength={20} value={draft.name} onChange={(event) => change({ name: event.target.value })} />
              </label>
              <label>
                적용 대상
                <TargetSelect teams={teams} value={draft.team_id} disabled={policy.is_base} onPick={(team_id) => change({ team_id, is_first: team_id === null && draft.is_first })} />
              </label>
              <label className="policy-first">
                <input type="checkbox" disabled={policy.is_base || draft.team_id !== null} checked={draft.is_first} onChange={(event) => change({ is_first: event.target.checked })} />
                팀 정책보다 우선 적용
              </label>
            </fieldset>
          </Block>
          <Budget teamId={draft.team_id} data={data} onSaved={onBudget} />
          <Block title="가드레일" isChanged={draft.guard_mode !== 'follow' && (draft.guard_mode !== base.guard_mode || !same(draft.guardrail_ids, bodyOf(base).guardrail_ids))}>
            <Chooser
              name="가드레일"
              mode={draft.guard_mode}
              hasFollow={!policy.is_base}
              follow={nextGuard.name}
              disabled={!canEdit}
              onMode={(guard_mode) => change({ guard_mode, guardrail_ids: guard_mode === 'chosen' ? usedGuards.map(({ id }) => id) : [] })}
              options={guards.map((g) => ({ key: g.id, label: g.name, note: can('guardrail.edit') ? `검사 대상 ${g.items.length}종` : '', isOn: usedGuards.includes(g), onPick: (isOn) => change({ guardrail_ids: toggle(draft.guardrail_ids, g.id, isOn) }) }))}
            />
          </Block>
          <Block title="사용 모델" isChanged={draft.alias_mode !== 'follow' && (draft.alias_mode !== base.alias_mode || !same(draft.aliases, base.aliases))}>
            <Chooser
              name="사용 모델"
              mode={draft.alias_mode}
              hasFollow={!policy.is_base}
              follow={nextAlias.name}
              disabled={!canEdit}
              onMode={(alias_mode) => change({ alias_mode, aliases: alias_mode === 'chosen' ? aliases.map((a) => a.alias).filter(allows) : [] })}
              options={aliases.map((a) => ({ key: a.alias, label: a.alias, note: [tierOf(a.alias) === a.alias ? '' : tierOf(a.alias), a.model].filter(Boolean).join(' · '), isOn: allows(a.alias), onPick: (isOn) => change({ aliases: toggle(draft.aliases, a.alias, isOn) }) }))}
            />
            <p className="policy-auto">
              <span>자동 라우팅</span> <b>{autoText(allows)}</b>
            </p>
          </Block>
        </div>
        {can('guardrail.edit') && <TryCard name={draft.name} items={members} text={sentence ?? sampleOf(members)} onText={setSentence} />}
      </div>
      {canEdit && (
        <form className="card policy-save" onSubmit={save}>
          <p>
            {changes.length ? `변경: ${changes.join(', ')}` : '변경 없음'}
            {moved && ` · 사용 중인 "${moved.name}" 꺼짐`}
          </p>
          {error && (
            <p role="alert" className="over">
              {error}
            </p>
          )}
          <label>
            사유
            <input
              maxLength={100}
              disabled={!changes.length}
              value={why}
              onChange={(event) => {
                setError('')
                setWhy(event.target.value)
              }}
            />
          </label>
          <button
            type="button"
            disabled={!changes.length}
            onClick={() => {
              setDraft(before)
              setWhy('')
              setError('')
            }}
          >
            취소
          </button>
          <button className="primary" disabled={isSending || !changes.length}>
            저장
          </button>
        </form>
      )}
      {dialog === 'switch' && <SwitchDialog policy={policy} policies={policies} onClose={() => setDialog(null)} onDone={onDone} />}
      {dialog === 'delete' && (
        <DeleteDialog
          name={policy.name}
          onClose={() => setDialog(null)}
          onDelete={async (reason) => {
            await consoleApi.deletePolicy(policy.id, reason)
            location.assign(pageLink(POLICY_PAGE))
            onDone(`${policy.name} 삭제 완료`)
          }}
        >
          <p>되돌릴 수 없음. 변경 기록은 남음</p>
        </DeleteDialog>
      )}
    </>
  )
}

/** 예산은 정책에 따로 저장하지 않는다. 예산 배분 화면과 같은 값을 같은 창으로 고친다 */
function Budget({ teamId, data: { teams, aliases, usage }, onSaved }: { teamId: number | null; data: Data; onSaved: () => void }) {
  const [isOpen, setIsOpen] = useState(false)
  const orgs = teams.flatMap((team) => {
    const found = usage.find((u) => u.team_id === team.id)
    return found ? [toOrg(team, found, [], [])] : []
  })
  const tops = orgs.filter(({ parent_id }) => !orgs.some(({ id }) => id === parent_id))
  // 맨 위 조직이 하나면 그 조직의 예산이 회사 전체 한도다
  const org = teamId === null ? (tops.length === 1 ? tops[0] : undefined) : orgs.find(({ id }) => id === teamId)
  const isWhole = teamId === null || org?.usage.org_budget_usd != null
  if (!can('budget.view')) {
    return (
      <Block title="예산·한도">
        <p className="muted">조회 권한 없음</p>
      </Block>
    )
  }
  const close = () => {
    setIsOpen(false)
    onSaved()
  }
  const facts: [string, string][] = org
    ? [
        [isWhole ? '월 예산 (아래 조직 포함)' : '월 예산', org.isOrg && org.budget === null ? '안 정함' : dollars(budgetOf(org, orgs))],
        ['이번 달 사용', dollars(org.used)],
        ...(isWhole ? [] : ([['예산 초과 시', org.team.on_limit === 'downgrade' ? `${org.team.low_cost_alias} 전환` : ON_LIMIT[org.team.on_limit][0]], ['분당 한도', `${org.team.requests_per_minute.toLocaleString()}회 · ${org.team.tokens_per_minute.toLocaleString()}토큰`]] as [string, string][])),
      ]
    : [
        ['월 예산 합계', dollars(tops.reduce((sum, top) => sum + budgetOf(top, orgs), 0))],
        ['이번 달 사용', dollars(tops.reduce((sum, top) => sum + Number(top.used), 0))],
      ]
  return (
    <section className="card policy-block">
      <div className="card-head">
        <h2>예산·한도</h2>
        {org && can('budget.total', org.id) ? <button onClick={() => setIsOpen(true)}>변경</button> : <a href={pageLink('예산/예산 배분')}>예산 배분</a>}
      </div>
      <dl className="facts policy-budget-facts">
        {facts.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {isOpen &&
        org &&
        (isWhole ? (
          <LimitForm
            title={`${org.name} 조직 전체 예산`}
            what="월 예산"
            first={org.usage.org_budget_usd}
            empty="예산 없음"
            hint={`아래 조직까지 이번 달에 ${dollars(org.usage.org_used_usd)} 사용`}
            note="예산 배분 화면과 같은 값. 저장하면 다음 요청부터 바로 적용"
            above={org.usage.org_left_by_id === org.id ? null : org.above}
            onSave={(amount) => consoleApi.setOrgBudget(org.id, amount)}
            onClose={close}
          />
        ) : (
          <TeamLimitDialog team={org.team} aliases={aliases} above={org.above} onClose={close} />
        ))}
    </section>
  )
}
