import { Bot, Building2, Database, FileCheck2, Server, ShieldCheck, Undo2 } from 'lucide-react'
import { useState } from 'react'
import { type CompanyBody, type CompanyPolicy, consoleApi, type MoveScope, type SavedPolicy, type ScopeChoice, type SyncedEdit } from './consoleApi'
import { ListHead, PickForm, REQUESTS, type RequestKey, RowButtons, Rules } from './CompanyRules'
import { dollars, shortTime } from './format'
import type { Trial } from './GuardDialogs'
import { itemBody, type Member } from './guardExample'
import { useSend } from './KeyPage'
import { can, isAdmin } from './login'
import { ApplyDialog } from './PolicyDialogs'
import { ModelTrial } from './ModelTrial'
import { AskTrial, Cards, membersOf, type Samples, samplesOf } from './PolicyFrame'
import type { PolicyData } from './PolicyManage'
import { shown, syncedText, usableServers } from './policyText'
import { type Column, SortTable } from './SortTable'

const Pick = ({ name, isOn, labels, disabled, onPick }: { name: string; isOn: boolean; labels: [on: string, off: string]; disabled: boolean; onPick: (isOn: boolean) => void }) => (
  <div className="co-pick" role="radiogroup" aria-label={name}>
    {[true, false].map((value) => (
      <label key={String(value)}>
        <input type="radio" name={name} disabled={disabled} checked={isOn === value} onChange={() => onPick(value)} />
        <b>{labels[value ? 0 : 1]}</b>
      </label>
    ))}
  </div>
)

const bodyOf = (c: CompanyPolicy): CompanyBody => ({
  approves_budget: c.approves_budget,
  approves_exception: c.approves_exception,
  can_edit_budget: c.can_edit_budget,
  budget_move: c.budget_move,
  can_edit_org: c.can_edit_org,
  org_move: c.org_move,
  items: Object.fromEntries(c.items.map((i) => [i.id, i.mode])),
  blocked_aliases: c.aliases.filter((a) => !a.is_allowed).map((a) => a.alias),
  servers: Object.fromEntries(c.servers.map((s) => [s.id, s.allowed])),
})
const MODES = { always: '모든 팀에서 검사', team: '고른 팀만 검사', out: '빼기' }
const same = (a: string[] | null, b: string[] | null) => (a === null || b === null ? a === b : a.length === b.length && a.every((v) => b.includes(v)))

const COMPANY = 99
const TOTAL = 100
type Kind = SyncedEdit['kind']
/** 모든 부서는 그 조직도의 마지막 단계다. 저장은 따로 해서 조직도가 깊어져도 모든 부서로 남는다 */
const scopeName = (scope: MoveScope, choices: ScopeChoice[]) => (scope === TOTAL ? '전체 수정' : `${scope === COMPANY ? choices.length : scope}단계`)
/** 조직도가 바뀌어 지금은 없는 단계면, 뜻이 같은 가장 높은 단계를 보인다 */
const scopeOf = (scope: MoveScope, choices: ScopeChoice[]): MoveScope | undefined => (scope === TOTAL ? TOTAL : choices.findLast((c) => c.scope <= scope)?.scope)
/** 예: 기획담당관 ↔ 예산담당관 (하위 부서 포함) */
const exampleText = ({ one, other, has_below }: NonNullable<ScopeChoice['example']>) => `예: ${one} ↔ ${other}${has_below ? ' (하위 부서 포함)' : ''}`
/** 예산이나 조직을 얼마나 넓게 바꿀 수 있는지. 0은 연동 값으로 고정 */
const reach = (c: CompanyBody, kind: Kind) => (c[`can_edit_${kind}`] ? c[`${kind}_move`] : 0)
const ruleText = (c: CompanyBody, kind: Kind, choices: ScopeChoice[]) => {
  const scope = reach(c, kind)
  return scope === 0 ? '연동 값으로 고정' : `${scopeName(scopeOf(scope, choices) ?? scope, choices)}${scope === TOTAL ? '' : ' 이동'}`
}

/** 적용하기 전에 보일, 바뀐 것 하나씩 */
function detailsOf(company: CompanyPolicy, before: CompanyBody, draft: CompanyBody, policies: SavedPolicy[]): string[] {
  const off = draft.blocked_aliases.filter((a) => !before.blocked_aliases.includes(a))
  const users = policies.filter((p) => p.is_on && p.alias_mode === 'chosen' && p.aliases.some((a) => off.includes(a)))
  const backs = (kind: Kind) => (reach(draft, kind) < reach(before, kind) ? company.edits.filter((e) => e.kind === kind).length : 0)
  return [
    ...company.items.filter((i) => draft.items[i.id] !== before.items[i.id]).map((i) => `${i.name}: ${MODES[draft.items[i.id]]}${draft.items[i.id] === 'out' && i.used_by.length ? ` (사용 중: ${i.used_by.join(', ')})` : ''}`),
    ...company.aliases.filter((a) => draft.blocked_aliases.includes(a.alias) !== before.blocked_aliases.includes(a.alias)).map((a) => `${a.alias}: ${draft.blocked_aliases.includes(a.alias) ? '막기' : '허용'}`),
    ...(users.length ? [`막은 모델을 쓰는 정책: ${users.map((p) => p.name).join(', ')}`] : []),
    ...company.servers.flatMap((s) => {
      const [was, is] = [before.servers[s.id], draft.servers[s.id]]
      if (same(was, is)) return []
      return [`${s.name}: ${is === null ? '전체 허용' : is.length ? `${is.join(', ')}만 허용` : '빼기'}`]
    }),
    ...REQUESTS.filter(([key]) => before[key] && !draft[key]).map(([, name]) => `${name}: 새 신청부터 바로 관리자 승인, 진행 중인 결재는 그대로 진행`),
    ...(['budget', 'org'] as const)
      .filter((kind) => reach(draft, kind) !== reach(before, kind))
      .map((kind) => `${kind === 'budget' ? '예산' : '조직'}: ${ruleText(draft, kind, company.scopes)}`),
    ...(backs('budget') ? [`관리자가 바꾼 조직 ${backs('budget')}곳의 예산이 연동 값으로 돌아감`] : []),
    ...(backs('org') ? [`관리자가 바꾼 조직 ${backs('org')}곳의 위 조직이 연동 값으로 돌아감`] : []),
  ]
}

const keyOf = (e: SyncedEdit) => `${e.team_id}-${e.item}`
const COLUMNS: Column<SyncedEdit>[] = [
  { name: '부서', value: (e) => e.team, show: (e) => <b>{e.team}</b> },
  { name: '항목', value: (e) => e.item, show: (e) => e.item },
  { name: '연동', value: (e) => (e.kind === 'org' ? syncedText(e, 'synced') : Number(e.synced)), show: (e) => <span className="muted">{syncedText(e, 'synced')}</span> },
  { name: '지금', value: (e) => (e.kind === 'org' ? syncedText(e, 'now') : Number(e.now)), show: (e) => <b className="co-on">{syncedText(e, 'now')}</b> },
  { name: '변경', size: 'c-who', value: (e) => e.created_at, show: (e) => `${e.name}, ${shortTime(e.created_at)}` },
  { name: '사유', size: 'c-why', value: (e) => e.reason, show: (e) => <span className="two-lines">{e.reason}</span> },
]

/** 받은 값을 고칠 수 있는지 정하고, 지금 다른 것을 보고 되돌린다 */
function Synced({ kind, company, draft, change, onUndo }: { kind: Kind; company: CompanyPolicy; draft: CompanyBody; change: (more: Partial<CompanyBody>) => void; onUndo: (edit: SyncedEdit) => void }) {
  const [name, system, at] = kind === 'budget' ? ['예산 수정', '재무 시스템', company.budget_synced_at] : ['조직 수정', '인사 시스템', company.org_synced_at]
  const field = `can_edit_${kind}` as const
  const scope = scopeOf(draft[`${kind}_move`], company.scopes)
  const choice = company.scopes.find((c) => c.scope === scope)
  const groups = choice?.groups ?? []
  const steps = [...company.scopes.map((c) => c.scope), ...(kind === 'budget' ? [TOTAL] : [])]
  const example = choice?.example ? exampleText(choice.example) : scope === TOTAL && `예: ${company.scopes.at(-1)!.groups[0].name} 예산 금액 수정`
  /** 저장된 단계를 다시 고르면 저장된 값 그대로 둔다. 낮은 값으로 바뀌면 고친 것이 연동 값으로 돌아간다 */
  const saved = company[`${kind}_move`]
  const pickScope = (next: MoveScope) => change({ [`${kind}_move`]: next === scopeOf(saved, company.scopes) ? saved : next })
  const pickLock = (isLocked: boolean) => change({ [field]: !isLocked, [`${kind}_move`]: isLocked ? saved : (scope === undefined ? steps[0] : draft[`${kind}_move`]) })
  const mine = company.edits.filter((e) => e.kind === kind)
  const undo: Column<SyncedEdit> = {
    name: '되돌리기',
    size: 'c-undo',
    value: () => null,
    show: (e) => (
      <button className="icon" aria-label={`${e.team} 연동 값으로 되돌리기`} title="연동 값으로 되돌리기" onClick={() => onUndo(e)}>
        <Undo2 size={16} aria-hidden />
      </button>
    ),
  }
  return (
    <>
      <div className="co-head">
        <h2>{name} 설정</h2>
        <span className="muted">{at ? `${system}, ${shortTime(at)} 연동` : `${system} 연동 전`}</span>
      </div>
      <Pick name={name} isOn={!draft[field]} labels={['연동 값으로 고정', '관리자 수정 허용']} disabled={!isAdmin()} onPick={pickLock} />
      {draft[field] && (
        <>
          <div className="co-head">
            <h3>이동 범위</h3>
          </div>
          <div className="co-steps" role="radiogroup" aria-label="이동 범위">
            {steps.map((step) => (
              <label key={step} className={scope !== undefined && step <= scope ? 'is-in' : undefined}>
                <input type="radio" name={`${kind}-scope`} disabled={!isAdmin()} checked={step === scope} onChange={() => pickScope(step)} />
                <b>{scopeName(step, company.scopes)}</b>
              </label>
            ))}
          </div>
          <p className="co-example">{example}</p>
          <div className={`co-lists${groups.length ? ' is-two' : ''}`}>
            {groups.length > 0 && (
              <div>
                <div className="co-head">
                  <h3>
                    이동 단위 <span className="muted">{groups.length}곳</span>
                  </h3>
                </div>
                <ul className="pol-rows co-groups" tabIndex={0} aria-label="이동할 수 있는 조직">
                  {groups.map(({ name, total, members }) => (
                    <li key={name} title={members.join(', ')}>
                      <b className="one-line">{name}</b>
                      <span className="muted">{kind === 'budget' ? dollars(total) : `${members.length}개 조직`}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div>
              <div className="co-head">
                <h3>
                  연동 값과 다름 <span className={mine.length ? 'co-on' : 'muted'}>{mine.length}건</span>
                </h3>
                {reach(draft, kind) < reach(bodyOf(company), kind) && mine.length > 0 && <b className="co-turn">적용하면 연동 값으로 돌아감</b>}
              </div>
              <div className="co-scroll" tabIndex={0} role="region" aria-label={`${name} 연동 값과 다름`}>
                {mine.length === 0 ? <p className="muted home-empty">{at ? '모두 연동 값과 같음' : '받은 파일 없음'}</p> : <SortTable rows={mine} keyOf={keyOf} columns={isAdmin() ? [...COLUMNS, undo] : COLUMNS} />}
              </div>
            </div>
          </div>
        </>
      )}
    </>
  )
}

/** 회사 기준으로 시험하는 칸. 적용하지 않은 변경도 넣어서 본다 */
function CompanyTrial({ members, text, onText }: Samples & { members: Member[] }) {
  const [trial, setTrial] = useState<{ key: string; trial: Trial } | null>(null)
  const { isSending, error, setError, send } = useSend()
  const body = members.map((m) => ({ ...itemBody(m), action: m.act }))
  // 문장이나 검사 항목을 바꾸면 앞의 결과는 맞지 않아 지운다
  const key = JSON.stringify([text, body])
  return (
    <AskTrial
      hint="왼쪽 검사 항목 선택 또는 직접 입력"
      text={text}
      isSending={isSending}
      disabled={!members.length}
      error={error}
      trial={trial?.key === key ? trial.trial : undefined}
      onText={(next) => {
        setError('')
        onText(next)
      }}
      onTest={() => void send(async () => setTrial({ key, trial: { items: members, result: await consoleApi.tryGuardrail(text, body) } }))}
    />
  )
}

/** 모든 팀에 적용하는 전사 정책 */
export function CompanyPage({ data, onDone }: { data: PolicyData; onDone: (message: string) => void }) {
  const { company, policies } = data
  const before = bodyOf(company)
  const [draft, setDraft] = useState(before)
  const [isApplying, setIsApplying] = useState(false)
  const [isAdding, setIsAdding] = useState(false)
  const [undoing, setUndoing] = useState<SyncedEdit | null>(null)
  const canEdit = can('policy.edit')
  const change = (more: Partial<CompanyBody>) => setDraft({ ...draft, ...more })
  const routed = REQUESTS.map(([key]) => key).filter((key) => draft[key])
  const route = (keys: RequestKey[]) => change(Object.fromEntries(REQUESTS.map(([key]) => [key, keys.includes(key)])))
  const [picked, setPicked] = useState(shown.card)
  const pick = (card: number) => {
    shown.card = card
    setPicked(card)
  }
  const [text, setText] = useState('')
  const [model, setModel] = useState<string>()
  // 적용하지 않은 변경도 넣어서 시험한다
  const members = membersOf(data.guards, () => false, data.items, { ...company, items: company.items.map((i) => ({ ...i, mode: draft.items[i.id] })) })
  const models = company.aliases.filter(({ alias }) => !draft.blocked_aliases.includes(alias))
  const asked = models.find(({ alias }) => alias === model) ?? models[0]
  const hasTrial = (picked === 0 && can('guardrail.edit')) || (picked === 1 && canEdit)
  const modes = Object.values(draft.items)
  const count = (mode: string) => modes.filter((one) => one === mode).length
  const inUse = company.servers.filter((s) => draft.servers[s.id]?.length !== 0).length
  const edits = (kind: Kind) => company.edits.filter((e) => e.kind === kind).length
  const lock = (kind: Kind) => ruleText(draft, kind, company.scopes)
  const changes = [
    company.items.some((i) => draft.items[i.id] !== before.items[i.id]) && '검사 항목',
    !same(draft.blocked_aliases, before.blocked_aliases) && 'AI 모델',
    company.servers.some((s) => !same(draft.servers[s.id], before.servers[s.id])) && 'MCP 서버',
    REQUESTS.some(([key]) => draft[key] !== before[key]) && '전자결재',
    reach(draft, 'budget') !== reach(before, 'budget') && '예산 수정',
    reach(draft, 'org') !== reach(before, 'org') && '조직 수정',
  ].filter((text) => text !== false)
  const cards = [
    { name: '검사 항목', Icon: ShieldCheck, about: [count('always') && `항상 검사 ${count('always')}개`, count('team') && `팀에서 선택 ${count('team')}개`].filter(Boolean).join(', ') || '없음' },
    { name: 'AI 모델', Icon: Bot, about: company.aliases.length ? `${company.aliases.length - draft.blocked_aliases.length}/${company.aliases.length}개 허용` : '등록된 모델 없음' },
    { name: 'MCP 서버', Icon: Server, about: company.servers.length ? `${inUse}/${company.servers.length}개 허용` : '등록된 서버 없음' },
    { name: '전자결재', Icon: FileCheck2, about: REQUESTS.filter(([key]) => draft[key]).map(([, name]) => name).join(', ') || '사용 안 함' },
    { name: '예산 수정', Icon: Database, about: lock('budget'), differs: edits('budget') },
    { name: '조직 수정', Icon: Building2, about: lock('org'), differs: edits('org') },
  ].map((card) => ({
    ...card,
    note: (
      <>
        {!!card.differs && `연동 값과 다름 ${card.differs}건`}
        {changes.includes(card.name) && <b className="co-turn">적용 전</b>}
      </>
    ),
  }))
  // 예산은 한쪽만 되돌리면 합계가 달라져, 이동만 할 수 있으면 옮긴 것을 모두 되돌린다
  const isAllUndone = undoing?.kind === 'budget' && company.budget_move < TOTAL
  const synced = { company, draft, change, onUndo: setUndoing }
  return (
    <div className="pol">
      <section className="card pol-head" aria-label="전사 정책">
        <div className="pol-fields">
          <h2>전사 정책</h2>
          {canEdit && (
            <div className="pol-apply">
              <span className="muted">{changes.length ? `적용하지 않은 변경 ${changes.length}개` : '모두 적용됨'}</span>
              <button disabled={!changes.length} onClick={() => setDraft(before)}>
                되돌리기
              </button>
              <button className="primary" disabled={!changes.length} onClick={() => setIsApplying(true)}>
                적용하기
              </button>
            </div>
          )}
        </div>
      </section>
      <Cards isOrdered={false} label="전사 정책 설정" cards={cards} picked={picked} onPick={pick} />
      <div className={hasTrial ? 'pol-two' : undefined}>
        <section className="card pol-panel co-panel" aria-label={`${cards[picked].name} 설정`} key={picked}>
          {picked < 3 && <Rules show={(['items', 'models', 'servers'] as const)[picked]} company={company} usable={usableServers(company.servers.map((s) => ({ ...s, allowed: null })), null, data.permissions, data.teams)} draft={draft} canEdit={canEdit} change={change} trial={{ text, onText: setText }} sampleOf={(id) => samplesOf(members.filter((m) => m.id === id))} model={canEdit ? asked?.alias : undefined} onModel={setModel} />}
          {picked === 3 && (
            <>
              <div className="co-head">
                <h2>전자결재 설정</h2>
              </div>
              <Pick name="전자결재" isOn={routed.length > 0} labels={['사용', '사용 안 함']} disabled={!isAdmin()} onPick={(isOn) => (isOn ? setIsAdding(true) : route([]))} />
              <ListHead name="결재할 신청" full={routed.length === REQUESTS.length && '신청 모두 추가됨'} onAdd={isAdmin() ? () => setIsAdding(true) : undefined} />
              <ul className="pol-rows" tabIndex={0} aria-label="결재할 신청">
                {routed.length === 0 && <li className="muted">모두 바로 관리자 승인</li>}
                {REQUESTS.filter(([key]) => draft[key]).map(([key, name]) => (
                  <li key={key}>
                    <span>{name}</span>
                    {isAdmin() && <RowButtons name={name} onRemove={() => route(routed.filter((k) => k !== key))} />}
                  </li>
                ))}
              </ul>
            </>
          )}
          {picked === 4 && <Synced kind="budget" {...synced} />}
          {picked === 5 && <Synced kind="org" {...synced} />}
        </section>
        {hasTrial && picked === 0 && <CompanyTrial members={members} text={text} onText={setText} />}
        {hasTrial && picked === 1 && <ModelTrial alias={asked?.alias} members={members} allows={(alias) => models.some((m) => m.alias === alias)} wait={asked && !asked.is_allowed && '허용을 적용한 뒤 시험 가능'} />}
      </div>
      {isAdding && (
        <PickForm
          title="전자결재 신청 추가"
          rows={REQUESTS.map(([id, name]) => ({ id, name }))}
          picked={routed}
          needed="신청 선택 필요"
          onClose={() => setIsAdding(false)}
          onSave={(keys) => {
            route(keys)
            setIsAdding(false)
          }}
        />
      )}
      {undoing && (
        <ApplyDialog
          policy={`${isAllUndone ? '이동한' : undoing.team} ${undoing.kind === 'budget' ? '예산' : '위 조직'}`}
          verb="되돌리기"
          changes={company.edits.filter((e) => (isAllUndone || e.team_id === undoing.team_id) && e.kind === undoing.kind).map((e) => `${isAllUndone ? `${e.team} ` : ''}${e.item} ${syncedText(e, 'now')} → ${syncedText(e, 'synced')}`)}
          warnings={[]}
          onClose={() => setUndoing(null)}
          onApply={async (reason) => {
            await consoleApi.restoreSynced(undoing.team_id, undoing.kind, reason)
            setUndoing(null)
            onDone(`${isAllUndone ? '이동한 예산' : undoing.team} 되돌리기 완료`)
          }}
        />
      )}
      {isApplying && (
        <ApplyDialog
          policy="전사 정책"
          changes={changes}
          warnings={detailsOf(company, before, draft, policies)}
          onClose={() => setIsApplying(false)}
          onApply={async (reason) => {
            await consoleApi.saveCompanyPolicy(draft, company.version, reason)
            onDone('적용 완료')
          }}
        />
      )}
    </div>
  )
}
