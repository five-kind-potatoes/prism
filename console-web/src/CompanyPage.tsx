import { Bot, Building2, Database, FileCheck2, Server, ShieldCheck, Undo2 } from 'lucide-react'
import { useState } from 'react'
import { type CompanyBody, type CompanyPolicy, consoleApi, type SavedPolicy, type SyncedEdit } from './consoleApi'
import { ListHead, PickForm, REQUESTS, type RequestKey, RowButtons, Rules } from './CompanyRules'
import { shortTime } from './format'
import type { Trial } from './GuardDialogs'
import { itemBody, sampleOf } from './guardExample'
import { useSend } from './KeyPage'
import { can, isAdmin } from './login'
import { ApplyDialog } from './PolicyDialogs'
import { AskTrial, askSamples, Cards, membersOf } from './PolicyFrame'
import type { PolicyData } from './PolicyManage'
import { shown, syncedText } from './policyText'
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
  can_edit_org: c.can_edit_org,
  items: Object.fromEntries(c.items.map((i) => [i.id, i.mode])),
  blocked_aliases: c.aliases.filter((a) => !a.is_allowed).map((a) => a.alias),
  servers: Object.fromEntries(c.servers.map((s) => [s.id, s.allowed])),
})
const MODES = { always: '모든 팀에서 검사', team: '고른 팀만 검사', out: '빼기' }
const same = (a: string[] | null, b: string[] | null) => (a === null || b === null ? a === b : a.length === b.length && a.every((v) => b.includes(v)))

/** 적용하기 전에 보일, 바뀐 것 하나씩 */
function detailsOf(company: CompanyPolicy, before: CompanyBody, draft: CompanyBody, policies: SavedPolicy[]): string[] {
  const off = draft.blocked_aliases.filter((a) => !before.blocked_aliases.includes(a))
  const users = policies.filter((p) => p.is_on && p.alias_mode === 'chosen' && p.aliases.some((a) => off.includes(a)))
  const locks = (kind: SyncedEdit['kind']) => before[`can_edit_${kind}`] && !draft[`can_edit_${kind}`] && company.edits.some((e) => e.kind === kind)
  return [
    ...company.items.filter((i) => draft.items[i.id] !== before.items[i.id]).map((i) => `${i.name}: ${MODES[draft.items[i.id]]}`),
    ...company.aliases.filter((a) => draft.blocked_aliases.includes(a.alias) !== before.blocked_aliases.includes(a.alias)).map((a) => `${a.alias}: ${draft.blocked_aliases.includes(a.alias) ? '막기' : '허용'}`),
    ...(users.length ? [`막은 모델을 쓰는 정책: ${users.map((p) => p.name).join(', ')}`] : []),
    ...company.servers.flatMap((s) => {
      const [was, is] = [before.servers[s.id], draft.servers[s.id]]
      if (same(was, is)) return []
      return [`${s.name}: ${is === null ? '전체 허용' : is.length ? `${is.join(', ')}만 허용` : '빼기'}`]
    }),
    ...REQUESTS.filter(([key]) => before[key] && !draft[key]).map(([, name]) => `${name}: 새 신청부터 바로 관리자 승인, 진행 중인 결재는 그대로 진행`),
    ...(locks('budget') ? ['관리자가 고친 예산이 연동 값으로 돌아감'] : []),
    ...(locks('org') ? ['관리자가 고친 조직이 연동 값으로 돌아감'] : []),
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
function Synced({ kind, company, draft, change, onUndo }: { kind: SyncedEdit['kind']; company: CompanyPolicy; draft: CompanyBody; change: (more: Partial<CompanyBody>) => void; onUndo: (edit: SyncedEdit) => void }) {
  const [name, system, at] = kind === 'budget' ? ['예산 수정', '재무 시스템', company.budget_synced_at] : ['조직 수정', '인사 시스템', company.org_synced_at]
  const field = `can_edit_${kind}` as const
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
      <Pick name={name} isOn={!draft[field]} labels={['연동 값으로 고정', '관리자 수정 허용']} disabled={!isAdmin()} onPick={(isLocked) => change({ [field]: !isLocked })} />
      <div className="co-head">
        <h3>
          연동 값과 다름 <span className={mine.length ? 'co-on' : 'muted'}>{mine.length}건</span>
        </h3>
        {!draft[field] && mine.length > 0 && <b className="co-turn">적용하면 연동 값으로 돌아감</b>}
      </div>
      <div className="co-scroll" tabIndex={0} role="region" aria-label={`${name} 연동 값과 다름`}>
        {mine.length === 0 ? <p className="muted home-empty">{at ? '모두 연동 값과 같음' : '받은 파일 없음'}</p> : <SortTable rows={mine} keyOf={keyOf} columns={isAdmin() ? [...COLUMNS, undo] : COLUMNS} />}
      </div>
    </>
  )
}

/** 회사 기준으로 시험하는 칸. 적용하지 않은 변경도 넣어서 본다 */
function CompanyTrial({ data: { guards, items, company }, modes }: { data: PolicyData; modes: CompanyBody['items'] }) {
  const members = membersOf(guards, () => false, items, { ...company, items: company.items.map((i) => ({ ...i, mode: modes[i.id] })) })
  const [sentence, setSentence] = useState<string | null>(null)
  const [trial, setTrial] = useState<{ key: string; trial: Trial } | null>(null)
  const { isSending, error, setError, send } = useSend()
  const text = sentence ?? sampleOf(members.slice(0, 1))
  const body = members.map((m) => ({ ...itemBody(m), action: m.act }))
  // 문장이나 검사 항목을 바꾸면 앞의 결과는 맞지 않아 지운다
  const key = JSON.stringify([text, body])
  return (
    <AskTrial
      samples={askSamples(members)}
      text={text}
      isSending={isSending}
      disabled={!members.length}
      error={error}
      trial={trial?.key === key ? trial.trial : undefined}
      onText={(next) => {
        setError('')
        setSentence(next)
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
  // 회사 기준을 정하는 블록 옆에 둔다
  const hasTrial = picked < 3 && can('guardrail.edit')
  const modes = Object.values(draft.items)
  const count = (mode: string) => modes.filter((one) => one === mode).length
  const inUse = company.servers.filter((s) => draft.servers[s.id]?.length !== 0).length
  const edits = (kind: SyncedEdit['kind']) => company.edits.filter((e) => e.kind === kind).length
  const lock = (canChange: boolean) => (canChange ? '관리자 수정 허용' : '연동 값으로 고정')
  const changes = [
    company.items.some((i) => draft.items[i.id] !== before.items[i.id]) && '검사 항목',
    !same(draft.blocked_aliases, before.blocked_aliases) && 'AI 모델',
    company.servers.some((s) => !same(draft.servers[s.id], before.servers[s.id])) && 'MCP 서버',
    REQUESTS.some(([key]) => draft[key] !== before[key]) && '전자결재',
    draft.can_edit_budget !== before.can_edit_budget && '예산 수정',
    draft.can_edit_org !== before.can_edit_org && '조직 수정',
  ].filter((text) => text !== false)
  const cards = [
    { name: '검사 항목', Icon: ShieldCheck, about: [count('always') && `항상 검사 ${count('always')}개`, count('team') && `팀에서 선택 ${count('team')}개`].filter(Boolean).join(', ') || '없음' },
    { name: 'AI 모델', Icon: Bot, about: company.aliases.length ? `${company.aliases.length - draft.blocked_aliases.length}/${company.aliases.length}개 허용` : '등록된 모델 없음' },
    { name: 'MCP 서버', Icon: Server, about: company.servers.length ? `${inUse}/${company.servers.length}개 허용` : '등록된 서버 없음' },
    { name: '전자결재', Icon: FileCheck2, about: REQUESTS.filter(([key]) => draft[key]).map(([, name]) => name).join(', ') || '사용 안 함' },
    { name: '예산 수정', Icon: Database, about: lock(draft.can_edit_budget), differs: edits('budget') },
    { name: '조직 수정', Icon: Building2, about: lock(draft.can_edit_org), differs: edits('org') },
  ].map((card) => ({
    ...card,
    note: (
      <>
        {!!card.differs && `연동 값과 다름 ${card.differs}건`}
        {changes.includes(card.name) && <b className="co-turn">적용 전</b>}
      </>
    ),
  }))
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
          {picked < 3 && <Rules show={(['items', 'models', 'servers'] as const)[picked]} company={company} draft={draft} canEdit={canEdit} change={change} />}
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
        {hasTrial && <CompanyTrial data={data} modes={draft.items} />}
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
          policy={`${undoing.team} ${undoing.kind === 'budget' ? '예산' : '위 조직'}`}
          verb="되돌리기"
          // 예산은 팀 예산과 조직 전체 예산을 함께 되돌린다
          changes={company.edits.filter((e) => e.team_id === undoing.team_id && e.kind === undoing.kind).map((e) => `${e.item} ${syncedText(e, 'now')} → ${syncedText(e, 'synced')}`)}
          warnings={[]}
          onClose={() => setUndoing(null)}
          onApply={async (reason) => {
            await consoleApi.restoreSynced(undoing.team_id, undoing.kind, reason)
            setUndoing(null)
            onDone(`${undoing.team} 되돌리기 완료`)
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
