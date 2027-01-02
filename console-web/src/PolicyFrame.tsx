import { ArrowRight, ChevronLeft, Lock, type LucideIcon } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { type AppliedPolicy, type CompanyPolicy, consoleApi, type PolicyBody, type PolicyMode, type SavedGuardrail, type SavedPolicy, type Team } from './consoleApi'
import { DeleteDialog, type Trial, TrialView } from './GuardDialogs'
import { ACTS, type Item, type Member, sampleOf } from './guardExample'
import { ListHead, PickForm, RowButtons } from './CompanyRules'
import { useSend } from './KeyPage'
import { can } from './login'
import { pageLink } from './menu'
import { ApplyDialog, Failure, SwitchDialog, TargetButton } from './PolicyDialogs'
import { GUARDRAIL_PAGE } from './PolicyGuardrails'
import type { PolicyData } from './PolicyManage'
import { canAdd, COMPANY, FOLLOW, isCompanyGuard, POLICY_PAGE } from './policyText'

export const toggle = <T,>(list: T[], value: T, isOn: boolean) => (isOn ? [...list, value] : list.filter((other) => other !== value))
export const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((value) => b.includes(value))
const STRENGTH = ['block', 'mask', 'log'] as const

/** 회사 기준의 검사 대상에, 고른 가드레일에서 팀이 더할 수 있는 것을 더한다. 게이트웨이처럼 여러 곳에 있으면 가장 강한 처리를 쓴다 */
export function membersOf(guards: SavedGuardrail[], added: (id: number) => boolean, items: Item[], company: CompanyPolicy): Member[] {
  const modeOf = (id: number) => company.items.find((i) => i.id === id)?.mode
  const picked = guards.flatMap((g) => g.items.filter(({ id }) => modeOf(id) === 'always' || (modeOf(id) === 'team' && added(g.id))))
  return items.flatMap((item) => {
    const [first] = picked.filter(({ id }) => id === item.id).sort((a, b) => STRENGTH.indexOf(a.action) - STRENGTH.indexOf(b.action))
    return first ? [{ ...item, act: first.action }] : []
  })
}
/** 회사 기준에 더한 가드레일. 기본 정책의 all은 더한 것이 없다는 뜻이다 */
export const guardOf = (mode: PolicyMode, ids: number[], isBase: boolean) => (id: number) => (mode === 'all' ? !isBase : ids.includes(id))
const onOff = (isOn: boolean) => (isOn ? '더함' : '더하지 않음')
export const guardDiffs = (choices: SavedGuardrail[], mine: (id: number) => boolean, theirs: (id: number) => boolean): Diff[] => choices.filter(({ id }) => mine(id) !== theirs(id)).map(({ id, name }) => [name, onOff(mine(id)), onOff(theirs(id))])

export type Diff = [name: string, mine: string, theirs: string]
export type Result = { text: string; tone: 'bad' | 'good' | 'plain' }
export type Step = { name: string; Icon: LucideIcon; about: string; diffs: Diff[]; clashes?: number; isLocked?: boolean; result?: Result; show: () => ReactNode }

export const Row = ({ name, note, children }: { name: string; note?: string; children: ReactNode }) => (
  <li>
    <span>
      {name}
      {note && <span className="muted">{note}</span>}
    </span>
    {children}
  </li>
)

/** 회사 기준은 잠긴 채로 보여 주고, 팀은 나머지 가드레일을 더하기만 한다 */
export function GuardRows({ data: { guards, company }, label, isBase, upper, mode, checks, trial, members, onPick }: { data: PolicyData; /** 줄을 누르면 그 안에서 실제로 검사하는 항목의 예시를 시험 질문에 더한다 */ trial: Samples; members: Member[]; label: string; isBase: boolean; upper: string; mode: PolicyMode; checks: (id: number) => boolean; onPick: (mode: PolicyMode, ids: number[]) => void }) {
  const canEdit = can('policy.edit')
  const seesGuards = can('guardrail.edit')
  const [isAdding, setIsAdding] = useState(false)
  const choices = guards.filter(({ name }) => canAdd(company, name))
  const used = choices.map(({ id }) => id).filter(checks)
  const set = (ids: number[]) => onPick(isBase && !ids.length ? 'all' : 'chosen', ids)
  const counts = (g: SavedGuardrail) => (seesGuards ? STRENGTH.flatMap((act) => (g.items.some((i) => i.action === act) ? [`${ACTS[act]} ${g.items.filter((i) => i.action === act).length}`] : [])).join(' · ') || '검사 대상 없음' : undefined)
  const noteOf = (g: SavedGuardrail) => company.items.filter((i) => i.mode === 'team' && i.guardrails.includes(g.name)).map((i) => i.name).join(', ')
  const samples = (g: SavedGuardrail) => samplesOf(members.filter((m) => g.items.some(({ id }) => id === m.id)))
  return (
    <>
      <ul className="pol-rows">
        <Row name={label}>
          <select aria-label={label} disabled={!canEdit} value={mode} onChange={(event) => onPick(event.target.value as PolicyMode, event.target.value === 'chosen' ? used : [])}>
            {!isBase && (
              <option value="follow">
                {FOLLOW} ({upper})
              </option>
            )}
            <option value="all">{isBase ? '없음' : '전체'}</option>
            <option value="chosen" disabled={!choices.length}>
              직접 선택
            </option>
          </select>
        </Row>
      </ul>
      <ListHead name="가드레일" full={used.length === choices.length && (choices.length ? '고를 수 있는 가드레일 모두 추가됨' : '팀에서 선택할 검사 항목 없음')} onAdd={canEdit ? () => setIsAdding(true) : undefined} />
      <ul className="pol-rows">
        {guards
          .filter((g) => !choices.includes(g))
          .map((g) => (
            <SampleRow
              key={g.id}
              name={g.name}
              note={counts(g)}
              trial={trial}
              samples={samples(g)}
              state={
                <b className={isCompanyGuard(company, g.name) ? 'co-fixed' : 'muted'}>
                  {isCompanyGuard(company, g.name) ? (
                    <>
                      <Lock size={14} aria-hidden /> {COMPANY}
                    </>
                  ) : (
                    '회사 기준에서 뺌'
                  )}
                </b>
              }
            />
          ))}
        {choices
          .filter(({ id }) => checks(id))
          .map((g) => (
            <SampleRow key={g.id} name={g.name} note={noteOf(g)} trial={trial} samples={samples(g)} state={<b className="co-on">더함</b>}>
              {canEdit && <RowButtons name={g.name} onRemove={() => set(used.filter((id) => id !== g.id))} />}
            </SampleRow>
          ))}
        {seesGuards && (
          <li className="pol-more">
            <a href={pageLink(GUARDRAIL_PAGE)}>가드레일 관리</a>
          </li>
        )}
      </ul>
      {isAdding && (
        <PickForm
          title="가드레일 추가"
          rows={choices.map((g) => ({ id: g.id, name: g.name, note: noteOf(g) }))}
          picked={used}
          onClose={() => setIsAdding(false)}
          onSave={(ids) => {
            set(ids)
            setIsAdding(false)
          }}
        />
      )}
    </>
  )
}

/** 저장된 정책을 고쳐서 보낼 모양으로 바꾼다 */
export const bodyOf = (p: SavedPolicy): PolicyBody => ({
  kind: p.kind,
  name: p.name,
  team_id: p.team_id,
  is_first: p.is_first,
  guard_mode: p.guard_mode,
  guardrail_ids: p.guardrails.map(({ id }) => id),
  alias_mode: p.alias_mode,
  aliases: p.aliases,
  tool_mode: p.tool_mode,
  tools: p.tools,
  result_mode: p.result_mode,
  result_guardrail_ids: p.result_guardrails.map(({ id }) => id),
})
type Setting = 'guard_mode' | 'alias_mode' | 'tool_mode' | 'result_mode'
/** 이 정책에서 정하지 않은 설정을 대신 정하는 정책. 순서는 서버가 정한 그대로 쓴다 */
export function nextPolicy(policy: SavedPolicy, teamId: number | null, setting: Setting, policies: SavedPolicy[], applied: AppliedPolicy[]): SavedPolicy {
  const line = applied.find((a) => a.team_id === teamId)?.policy_ids ?? []
  // 켜면 꺼질 같은 대상의 정책은 건너뛴다
  return line.flatMap((id) => policies.filter((p) => p.id === id)).find((p) => p.id !== policy.id && p[setting] !== 'follow' && (p.is_base || p.team_id !== teamId)) ?? policies.find((p) => p.is_base)!
}

/** 왼쪽 줄을 누르면 시험 질문에 더하는 예시. 검사 항목마다 걸릴 만한 것 하나다 */
export const samplesOf = (members: Member[]) => members.map((m) => sampleOf([m])).filter(Boolean)
export type Samples = { text: string; onText: (text: string) => void }
/** 예시를 맨 아래 줄에 더한다. 모두 있으면 그 줄을 뺀다 */
function useSamples({ text, onText }: Samples, samples: string[]) {
  const lines = text.split('\n')
  const isOn = samples.length > 0 && samples.every((sample) => lines.includes(sample))
  const next = (isOn ? lines.filter((line) => !samples.includes(line)) : [...lines, ...samples.filter((sample) => !lines.includes(sample))]).filter(Boolean).join('\n')
  return { isOn, disabled: !samples.length || next.length > 2000, toggle: () => onText(next) }
}
/** 누르면 시험 질문에 들어가는 줄. 연필과 쓰레기통은 줄과 따로 눌린다 */
export const PickRow = ({ name, note, state, isOn, disabled, title, onPick, children }: { name: string; note?: string; state?: ReactNode; isOn: boolean; disabled?: boolean; title: string; onPick: () => void; children?: ReactNode }) => (
  <li className={isOn ? 'co-row is-on' : 'co-row'}>
    <button type="button" aria-pressed={isOn} disabled={disabled} title={disabled ? undefined : title} onClick={onPick}>
      <span>
        {name}
        {note && <span className="muted">{note}</span>}
      </span>
      {state}
    </button>
    {children}
  </li>
)
export function SampleRow({ trial, samples, ...row }: { trial: Samples; samples: string[]; name: string; note?: string; state?: ReactNode; children?: ReactNode }) {
  const { isOn, disabled, toggle } = useSamples(trial, samples)
  return <PickRow {...row} isOn={isOn} disabled={disabled} title={isOn ? '시험 질문에서 예시 빼기' : '시험 질문에 예시 추가'} onPick={toggle} />
}

/** 질문 하나를 게이트웨이의 실제 검사로 시험하는 칸 */
export function AskTrial({ hint, text, trial, isSending, disabled, error = '', onText, onTest }: { /** 빈 칸에 보일 글 */ hint: string; text: string; trial?: Trial; isSending: boolean; disabled: boolean; error?: string; onText: (text: string) => void; onTest: () => void }) {
  const box = useRef<HTMLTextAreaElement>(null)
  // 왼쪽에서 더한 줄이 보이게 내린다. 직접 적는 동안에는 움직이지 않는다
  useEffect(() => {
    if (document.activeElement !== box.current) box.current?.scrollTo(0, box.current.scrollHeight)
  }, [text])
  return (
    <section className="card pol-panel" aria-label="시험 질문">
      <h2>시험 질문</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          onTest()
        }}
      >
        <label htmlFor="policy-try">질문</label>
        <textarea ref={box} id="policy-try" rows={3} maxLength={2000} placeholder={hint} value={text} onChange={(event) => onText(event.target.value)} />
        <button className="primary" disabled={isSending || !text.trim() || disabled}>
          {isSending ? '시험 중' : '시험하기'}
        </button>
      </form>
      <div className="pol-scroll pol-trial" role="region" aria-label="시험 결과" aria-live="polite" tabIndex={0}>
        <Failure error={error} />
        {trial && (
          <section className="rail-result">
            <TrialView {...trial} />
          </section>
        )}
      </div>
    </section>
  )
}

type Card = Omit<Step, 'diffs' | 'show'> & { /** 눈에 띄게 보일 것 */ note?: ReactNode }
/** 위에 한 줄로 두는 블록. 누르면 아래에 그 설정이 나온다 */
export const Cards = ({ cards, picked, isOrdered, label, onPick }: { cards: Card[]; picked: number; /** 차례로 지나가는 것이면 번호와 화살표를 붙인다 */ isOrdered: boolean; label: string; onPick: (card: number) => void }) => (
  <ol className={`pol-flow co-steps-${cards.length}${isOrdered ? '' : ' co-cards'}`} aria-label={label}>
    {cards.map(({ name, Icon, about, note, clashes, isLocked, result }, i) => (
      <li key={name}>
        <button aria-pressed={i === picked} className={isLocked ? 'pol-fixed' : undefined} onClick={() => onPick(i)}>
          {isOrdered && (
            <span className="pol-no">
              {i + 1}
              {clashes ? <span className="pol-bad">충돌 {clashes}</span> : isLocked && <Lock size={16} aria-label="고정" />}
            </span>
          )}
          <Icon size={28} strokeWidth={1.6} aria-hidden />
          <b>{name}</b>
          <span className="muted">{about}</span>
          {note && <span className="pol-diff">{note}</span>}
          {result && <span className={`pol-result ${result.tone}`}>{result.text}</span>}
        </button>
        {isOrdered && i < cards.length - 1 && <ArrowRight size={24} aria-hidden />}
      </li>
    ))}
  </ol>
)

type Draft = Pick<PolicyBody, 'name' | 'team_id' | 'is_first'>
type FrameProps = {
  policy: SavedPolicy
  /** 같은 종류의 정책 모두 */
  policies: SavedPolicy[]
  teams: Team[]
  draft: Draft
  /** 복사할 때 쓰는, 저장된 그대로의 값 */
  saved: PolicyBody
  changes: string[]
  warnings?: string[]
  error: string
  setError: (text: string) => void
  steps: Step[]
  picked: number
  onPick: (step: number) => void
  onChange: (more: Partial<Draft>) => void
  onReset: () => void
  /** 적용할 수 없는 까닭. 없으면 빈 글 */
  check: () => string
  onApply: (reason: string) => Promise<unknown>
  onDone: (message: string) => void
  trial: ReactNode
}
/** 정책 설정의 틀. 이름과 대상, 지나가는 순서, 고른 블록의 설정을 보여 준다 */
export function PolicyFrame({ policy, policies, teams, draft, saved, changes, warnings = [], error, setError, steps, picked, onPick, onChange, onReset, check, onApply, onDone, trial }: FrameProps) {
  const [dialog, setDialog] = useState<'apply' | 'delete' | 'switch' | null>(null)
  const { isSending, error: copyError, send } = useSend()
  const canEdit = can('policy.edit')
  const step = steps[picked]
  const old = policy.is_on && draft.team_id !== policy.team_id ? policies.find((p) => p.is_on && !p.is_base && p.id !== policy.id && p.team_id === draft.team_id) : undefined
  function apply() {
    const wrong = check()
    if (wrong) setError(wrong)
    else setDialog('apply')
  }
  function copy() {
    const names = policies.map(({ name }) => name)
    const end = (n: number) => (n === 1 ? ' 복사' : ` 복사 ${n}`)
    let n = 1
    while (names.includes(policy.name.slice(0, 20 - end(n).length) + end(n))) n += 1
    void send(async () => {
      const { id } = await consoleApi.createPolicy({ ...saved, name: policy.name.slice(0, 20 - end(n).length) + end(n) })
      location.assign(pageLink(POLICY_PAGE, id))
    })
  }
  return (
    <div className="pol">
      <section className="card pol-head" aria-label="정책 설정">
        <div className="pol-title">
          <a className="pol-back" href={pageLink(POLICY_PAGE)}>
            <ChevronLeft size={18} aria-hidden /> 정책 목록
          </a>
          <h2>정책 설정</h2>
        </div>
        <div className="pol-fields">
          <label className="pol-name">
            정책 이름
            <input maxLength={20} disabled={!canEdit} value={draft.name} onChange={(event) => onChange({ name: event.target.value })} />
          </label>
          <label>
            적용 대상
            <TargetButton
              teams={teams}
              value={draft.team_id}
              disabled={!canEdit || policy.is_base}
              onPick={(team_id) => onChange({ team_id, is_first: team_id === null && draft.is_first })}
            />
          </label>
          {draft.team_id === null && !policy.is_base && (
            <label>
              우선권
              <select disabled={!canEdit} value={draft.is_first ? 'top' : 'last'} onChange={(event) => onChange({ is_first: event.target.value === 'top' })}>
                <option value="last">팀 정책을 먼저 적용</option>
                <option value="top">모든 팀에 우선 적용</option>
              </select>
            </label>
          )}
          {canEdit && !policy.is_base ? (
            <button className="pol-switch" role="switch" aria-checked={policy.is_on} aria-label={`${policy.name} 사용`} disabled={changes.length > 0} title={changes.length ? '변경을 적용하거나 되돌린 뒤 가능' : undefined} onClick={() => setDialog('switch')}>
              <i aria-hidden /> {policy.is_on ? '켜짐' : '꺼짐'}
            </button>
          ) : (
            <b className={policy.is_on ? 'pol-on' : 'muted'}>{policy.is_base ? '항상 켜짐' : policy.is_on ? '켜짐' : '꺼짐'}</b>
          )}
          {canEdit && (
            <>
              <button disabled={isSending || changes.length > 0} title={changes.length ? '변경을 적용하거나 되돌린 뒤 가능' : undefined} onClick={copy}>
                복사
              </button>
              {!policy.is_base && (
                <button className="pol-delete" disabled={policy.is_on} title={policy.is_on ? '끈 뒤 삭제 가능' : undefined} onClick={() => setDialog('delete')}>
                  삭제
                </button>
              )}
              <div className="pol-apply">
                <span className="muted">{changes.length ? `적용하지 않은 변경 ${changes.length}개` : '모두 적용됨'}</span>
                <button
                  disabled={!changes.length}
                  onClick={() => {
                    onReset()
                    setError('')
                  }}
                >
                  되돌리기
                </button>
                <button className="primary" disabled={!changes.length} onClick={apply}>
                  적용하기
                </button>
              </div>
            </>
          )}
        </div>
        <Failure error={error || copyError} />
      </section>
      <Cards
        isOrdered
        label="지나가는 순서"
        cards={steps.map((one) => ({
          ...one,
          note: one.diffs.length > 0 && (
            <>
              <b>기본 정책과 다름</b>
              {one.diffs.map(([what]) => what).join(', ')}
            </>
          ),
        }))}
        picked={picked}
        onPick={onPick}
      />
      <div className={trial ? 'pol-two' : undefined}>
        <section className="card pol-panel" aria-label="블록 설정">
          <h2>{step.name} 설정</h2>
          <div className="pol-scroll" key={picked} tabIndex={0} role="region" aria-label={`${step.name} 설정`}>
            {step.diffs.length > 0 && (
              <div className="pol-diffs">
                <b>기본 정책과 다름</b>
                {step.diffs.map(([name, mine, theirs]) => (
                  <div key={name}>
                    <b>{name}</b>
                    <span>이 정책: {mine}</span>
                    <span>기본 정책: {theirs}</span>
                  </div>
                ))}
              </div>
            )}
            {step.show()}
          </div>
        </section>
        {trial}
      </div>
      {dialog === 'apply' && (
        <ApplyDialog
          policy={policy.name}
          changes={changes}
          warnings={[...(old ? [`사용 중인 "${old.name}" 꺼짐`] : []), ...warnings]}
          onClose={() => setDialog(null)}
          onApply={async (reason) => {
            await onApply(reason)
            onDone('적용 완료 · 작업 기록에 저장')
          }}
        />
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
    </div>
  )
}
