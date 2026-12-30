import { Bot, Check, ChevronLeft, CircleCheck, CircleX, Copy, KeyRound, type LucideIcon, ShieldCheck, Trash2, TriangleAlert, Wallet } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { teamOf } from './aiExample'
import { budgetApi, homeApi, type Organization } from './api'
import { DeletePolicy } from './DeletePolicy'
import { exactTime, monthLabel, won } from './format'
import { type Edit, LimitDialog } from './LimitDialog'
import { useLoad, Waiting } from './load'
import { pageLink } from './menu'
import { Meter } from './Meter'
import { backupsOf, BASE_ID, EVERYONE, isWorking, ON_LIMIT, type OnLimit, type Policy, type Question, TEAMS, teamsOf, tryPolicy } from './policyExample'
import { PolicyGuardrails } from './PolicyGuardrails'
import { PolicyModels } from './PolicyModels'
import { addPolicy, allGuardrails, applyPolicy, editPolicy, insteadOf, isChanged, isSame, isUnsaved, keysOf, rememberOpen, replacedBy, revertPolicy, savePolicy, servicesOf, store } from './policyStore'
import type { Login } from './tempLogin'

export const POLICY_PAGE = '정책/정책관리'
export const POLICY_LIST_PAGE = '정책/정책총괄'

type StepId = 'key' | 'privacy' | 'limit' | 'model'
/** 단계마다 맡은 설정만 골라, 적용한 값과 다른지 비교한다. */
const partOf: Record<StepId, (policy: Policy) => unknown> = {
  key: (p) => [p.keyRequestsPerMinute, p.keyTokensPerMinute],
  privacy: (p) => p.guards,
  limit: (p) => [p.onLimit, p.lowCostAlias, p.requestsPerMinute, p.tokensPerMinute],
  model: (p) => [p.models, p.showModel],
}

const FAILED = '브라우저에 저장하지 못했어요. 새로고침하면 사라져요'

/** 적용할 수 없는 까닭. 없으면 빈 글자다 */
export function problemOf(policy: Policy): string {
  const name = policy.name.trim()
  if (!name) return '정책 이름을 입력해 주세요'
  if (store.draft.policies.some((p) => p.id !== policy.id && p.name.trim() === name)) return '같은 이름의 정책이 있어요'
  const limits = [policy.keyRequestsPerMinute, policy.keyTokensPerMinute, policy.requestsPerMinute, policy.tokensPerMinute]
  if (limits.some((limit) => limit < 1)) return '분당 한도는 1 이상이어야 해요'
  if (!policy.isOn) return ''
  if (Object.keys(policy.models).length === 0) return 'AI 호출에서 별칭을 불러와 주세요'
  return policy.onLimit === 'downgrade' && !policy.models[policy.lowCostAlias] ? '예산·호출 한도에서 전환할 저비용 모델을 골라 주세요' : ''
}

/** openId가 없으면 마지막에 연 정책을, 그것도 없으면 대상을 고를 수 있는 첫 정책을 연다. 기본 정책은 대상이 고정이라 다른 정책이 없을 때만 연다 */
export function PolicyPage({ login, id: openId }: { login: Login; id?: number }) {
  const ownTeam = teamOf(login) // 팀장은 자기 팀에 적용할 수 있는 정책을 보기만 한다
  const visible = store.draft.policies.filter((p) => !ownTeam || teamsOf(p).includes(ownTeam))
  const id = openId ?? visible.find((p) => p.id === store.openId)?.id ?? visible.find((p) => p.id !== BASE_ID)?.id ?? BASE_ID
  const canEdit = !ownTeam
  const [step, setStep] = useState<StepId>('key')
  const [, setVersion] = useState(0) // store를 바꿀 때마다 올려서 다시 그린다
  const [notice, setNotice] = useState('')
  const [isDeleting, setIsDeleting] = useState(false)

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 2500)
    return () => clearTimeout(timer)
  }, [notice])
  useEffect(() => rememberOpen(id), [id])
  const isUnsavedNow = isUnsaved(id)
  useEffect(() => {
    if (!isUnsavedNow) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault() // 저장하지 않고 새로고침하거나 창을 닫으면 브라우저가 묻는다
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [isUnsavedNow])

  const { applied } = store
  const policy = visible.find((p) => p.id === id)
  const before = applied.policies.find((p) => p.id === id)
  if (!policy || !before) {
    return (
      <>
        <BackLink />
        <p className="muted">볼 수 없는 정책이에요. 삭제됐거나 다른 팀의 정책일 수 있어요.</p>
      </>
    )
  }

  const redraw = () => setVersion((version) => version + 1)
  function change(more: Partial<Policy>) {
    editPolicy(id, more)
    redraw()
  }
  const isBase = id === BASE_ID
  const isStepChanged = (step: StepId) => !isSame(partOf[step](policy), partOf[step](before))
  const isDirty = isChanged(id)
  const problem = problemOf(policy)
  const old = replacedBy(policy)
  // 사용 중이던 정책을 끄거나 다른 대상으로 옮기면, 원래 대상에는 다른 정책이 적용된다
  const next = policy.isOn && [before.target, EVERYONE].includes(policy.target) ? undefined : insteadOf(before)
  const teams = teamsOf(policy).filter((team) => !ownTeam || team === ownTeam)

  const aliases = store.aliases.filter(({ name }) => policy.models[name])
  const guardCount = Object.keys(policy.guards).length
  const steps: { id: StepId; name: string; icon: LucideIcon; summary: string }[] = [
    { id: 'key', name: '사용자 확인', icon: KeyRound, summary: `Prism 키 ${teams.reduce((sum, team) => sum + keysOf(team).length, 0)}개` },
    { id: 'privacy', name: '개인정보 검사', icon: ShieldCheck, summary: guardCount > 0 ? `가드레일 ${guardCount}개` : '가드레일 없음' },
    { id: 'limit', name: '예산·호출 한도', icon: Wallet, summary: `초과 시 ${ON_LIMIT[policy.onLimit][0]}` },
    { id: 'model', name: 'AI 호출', icon: Bot, summary: aliases.length > 0 ? `별칭 ${aliases.length}개, 예비 모델 ${aliases.reduce((sum, alias) => sum + backupsOf(policy, alias).length, 0)}개` : '별칭 없음' },
  ]
  const current = steps.find((s) => s.id === step)!

  return (
    <>
      <BackLink />
      <section className="card policy-head" aria-label="정책 정보">
        <fieldset disabled={!canEdit} className="policy-fields">
          <label>
            <span className="small muted">정책 이름</span>
            <input maxLength={50} value={policy.name} onChange={(event) => change({ name: event.target.value })} />
          </label>
          <label>
            <span className="small muted">적용 대상</span>
            <select value={policy.target} disabled={isBase} onChange={(event) => change({ target: event.target.value })}>
              {[EVERYONE, ...TEAMS].map((target) => (
                <option key={target}>{target}</option>
              ))}
            </select>
          </label>
          <label className="policy-on">
            <input type="checkbox" checked={policy.isOn} disabled={isBase} onChange={(event) => change({ isOn: event.target.checked })} />
            정책 사용
          </label>
        </fieldset>
        {canEdit && (
          <>
            {isBase && <p className="small muted">따로 정한 정책이 없는 팀에 적용되는 정책이라 대상이 모든 팀으로 고정돼요. 팀을 고르려면 정책 목록에서 새 정책을 만들어 주세요.</p>}
            {old && <p className="notice warn">적용하면 {policy.target}에 사용 중인 "{old.name}" 정책은 꺼져요.</p>}
            {next && <p className="notice warn">적용하면 {before.target}에 대신 적용되는 정책: {next.name}</p>}
            {policy.isOn && guardCount === 0 && <p className="notice warn">가드레일이 없어서 적용하면 {policy.target}의 개인정보를 검사하지 않아요.</p>}
            <div className="policy-actions">
              <button onClick={() => (location.hash = pageLink(POLICY_PAGE, addPolicy(policy)))}>
                <Copy size={16} aria-hidden /> 복사
              </button>
              {!isBase && (
                <button onClick={() => setIsDeleting(true)}>
                  <Trash2 size={16} aria-hidden /> 삭제
                </button>
              )}
              <span className={problem ? 'over' : 'muted'} role="status">
                {problem || (isUnsavedNow ? '저장하지 않은 변경 있음' : isDirty ? '저장됨, 적용 전' : '모두 적용됨')}
              </span>
              <button
                disabled={!isDirty}
                onClick={() => {
                  revertPolicy(id)
                  redraw()
                }}
              >
                되돌리기
              </button>
              <button
                disabled={!isUnsavedNow}
                onClick={() => {
                  setNotice(savePolicy(id) ? '저장했어요' : FAILED)
                  redraw()
                }}
              >
                저장
              </button>
              <button
                className="primary"
                disabled={!isDirty || problem !== ''}
                onClick={() => {
                  change({ name: policy.name.trim() })
                  setNotice(applyPolicy({ ...policy, name: policy.name.trim() }) ? '적용했어요' : FAILED)
                }}
              >
                적용
              </button>
            </div>
          </>
        )}
      </section>

      <ol className="policy-flow">
        {steps.map(({ id, name, icon: Icon, summary }, i) => (
          <li key={id}>
            <button aria-pressed={id === step} onClick={() => setStep(id)}>
              <span className="row muted">
                <Icon size={20} aria-hidden />
                <b>
                  {i + 1}. {name}
                </b>
                {isStepChanged(id) && <span className="small policy-changed">변경됨</span>}
              </span>
              <span className="small muted">{summary}</span>
            </button>
          </li>
        ))}
      </ol>

      <div className="policy-two">
        <section className="card" aria-label={`${current.name} 설정`}>
          <h2>{current.name}</h2>
          <fieldset key={step} disabled={!canEdit}>
            {step === 'key' && <Keys teams={teams} policy={policy} onChange={change} />}
            {step === 'privacy' && <PolicyGuardrails guards={policy.guards} canEdit={canEdit} onChange={(guards) => change({ guards })} />}
            {step === 'limit' && <Limits login={login} teams={teams} policy={policy} onChange={change} onSaved={() => setNotice('예산을 저장했어요')} />}
            {step === 'model' && <PolicyModels policy={policy} canEdit={canEdit} onChange={change} />}
          </fieldset>
        </section>
        <TestCard key={policy.target} teams={teams} policy={policy} />
      </div>

      {isDeleting && (
        <DeletePolicy
          policy={before}
          onClose={() => setIsDeleting(false)}
          onDeleted={() => location.replace(pageLink(POLICY_LIST_PAGE))} // 뒤로 가기로 지운 정책에 돌아오지 않게 한다
        />
      )}

      <div role="status" className="toast-area">
        {notice && (
          <span className="toast">
            {notice !== FAILED && <Check size={16} aria-hidden />} {notice}
          </span>
        )}
      </div>
    </>
  )
}

const BackLink = () => (
  <a className="back-link" href={pageLink(POLICY_LIST_PAGE)}>
    <ChevronLeft size={16} aria-hidden /> 정책 목록
  </a>
)

function Setting({ label, note, children }: { label: string; note?: string; children: ReactNode }) {
  return (
    <label className="policy-row">
      <span>
        {label}
        {note && <span className="small muted">{note}</span>}
      </span>
      {children}
    </label>
  )
}

function NumberInput({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  return (
    <input
      inputMode="numeric"
      aria-invalid={value < 1}
      value={value ? value.toLocaleString('ko-KR') : ''}
      onChange={(event) => onChange(Number(event.target.value.replace(/\D/g, '').slice(0, 9)))}
    />
  )
}

function Keys({ teams, policy, onChange }: { teams: string[]; policy: Policy; onChange: (more: Partial<Policy>) => void }) {
  return (
    <>
      <p className="muted">서비스마다 발급한 Prism 키로 팀을 확인하고, 키마다 호출 한도를 적용해요.</p>
      <div className="policy-settings">
        <Setting label="키 분당 요청 수" note="키 하나가 1분 동안 보낼 수 있는 요청">
          <NumberInput value={policy.keyRequestsPerMinute} onChange={(keyRequestsPerMinute) => onChange({ keyRequestsPerMinute })} />
        </Setting>
        <Setting label="키 분당 토큰 수" note="키 하나가 1분 동안 쓸 수 있는 토큰">
          <NumberInput value={policy.keyTokensPerMinute} onChange={(keyTokensPerMinute) => onChange({ keyTokensPerMinute })} />
        </Setting>
      </div>
      {teams.map((team) => (
        <div key={team} className="policy-route">
          <h3>{team}의 Prism 키</h3>
          <ul className="policy-list">
            {keysOf(team).map((key) => (
              <li key={key.id} className="row">
                <span>
                  {key.service}
                  <span className="small muted policy-note">
                    허용 모델 {key.aliases?.join(', ') ?? '전체'} · 만료일 {exactTime(key.expires).slice(0, 10)}
                  </span>
                </span>
                <span className="small muted request-id fixed">{key.prefix}…</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </>
  )
}

/** 예산은 정책의 값이 아니라 팀의 값이다. 예산 배분과 같은 API로 바로 저장하고, 초과 시 처리와 분당 한도만 정책에 담는다 */
function Limits({ login, teams, policy, onChange, onSaved }: { login: Login; teams: string[]; policy: Policy; onChange: (more: Partial<Policy>) => void; onSaved: () => void }) {
  const [edit, setEdit] = useState<Edit | null>(null)
  const { data, ...waiting } = useLoad(homeApi(login.id).budget, login.id)
  const budgets = data && (login.role === 'admin' ? data.organizations.filter(({ name }) => teams.includes(name)) : [data.total])
  const editBudget = (budget: Organization) =>
    setEdit({
      title: `${budget.name} 월 한도`,
      description: '정책의 적용 버튼과 상관없이, 저장하면 팀 예산이 바로 바뀌어요.',
      amount: budget.monthly_limit_krw,
      used: budget.used_krw,
      hasStartMonth: true,
      save: (amount, month, isConfirmed) => budgetApi(login.id).setOrganization(budget.organization_id, amount, month, isConfirmed),
    })
  return (
    <>
      <div className="policy-budget">
        <div className="row">
          <span>
            이번 달 팀 예산
            <span className="small muted policy-note">예산 배분과 같은 값이에요. 정책을 바꿔도 그대로예요.</span>
          </span>
          <a href={pageLink('예산/예산 배분', teams.length === 1 ? budgets?.[0]?.organization_id : undefined)} className="fixed">예산 배분 보기</a>
        </div>
        {!budgets && <Waiting {...waiting} />}
        {budgets?.map((budget) => (
          <div key={budget.organization_id} className="policy-team-budget">
            <span className="row">
              <span>{budget.name}</span>
              <span className="small muted">
                {won(budget.used_krw)}
                {budget.monthly_limit_krw === null ? ' 사용, 한도 없음' : ` / ${won(budget.monthly_limit_krw)} (${budget.usage_percent}%)`}
              </span>
            </span>
            <Meter percent={budget.usage_percent} step={budget.limit_step} label={`${budget.name} 한도 사용률`} />
            {login.role === 'admin' && (
              <button type="button" aria-label={`${budget.name} 예산 변경`} onClick={() => editBudget(budget)}>
                변경
              </button>
            )}
            {budget.scheduled.map((next) => (
              <span key={next.start_month} className="small muted">
                {monthLabel(next.start_month)}부터 {won(next.monthly_limit_krw)}
              </span>
            ))}
          </div>
        ))}
      </div>
      {edit && (
        <LimitDialog
          edit={edit}
          onClose={() => setEdit(null)}
          onSaved={() => {
            setEdit(null)
            waiting.retry()
            onSaved()
          }}
        />
      )}
      <div className="policy-choices" role="radiogroup" aria-label="예산을 다 쓰면">
        <h3>예산을 다 쓰면</h3>
        {(Object.keys(ON_LIMIT) as OnLimit[]).map((value) => (
          <label key={value}>
            <input type="radio" name="on-limit" checked={policy.onLimit === value} onChange={() => onChange({ onLimit: value })} />
            <span>
              {ON_LIMIT[value][0]}
              <span className="small muted policy-note">{ON_LIMIT[value][1]}</span>
            </span>
          </label>
        ))}
      </div>
      {policy.onLimit === 'downgrade' && (
        <Setting label="전환할 저비용 모델">
          <select value={policy.models[policy.lowCostAlias] ? policy.lowCostAlias : ''} onChange={(event) => onChange({ lowCostAlias: event.target.value })}>
            <option value="" disabled>
              불러온 별칭에서 선택
            </option>
            {Object.keys(policy.models).map((alias) => (
              <option key={alias}>{alias}</option>
            ))}
          </select>
        </Setting>
      )}
      <Setting label="팀 분당 요청 수" note="팀의 모든 키를 합한 한도">
        <NumberInput value={policy.requestsPerMinute} onChange={(requestsPerMinute) => onChange({ requestsPerMinute })} />
      </Setting>
      <Setting label="팀 분당 토큰 수" note="팀의 모든 키를 합한 한도">
        <NumberInput value={policy.tokensPerMinute} onChange={(tokensPerMinute) => onChange({ tokensPerMinute })} />
      </Setting>
    </>
  )
}

const SAMPLES: [label: string, text: string][] = [
  ['전화번호', '010-1234-5678로 보낼 안내 문자 써 줘'],
  ['주민등록번호', '900101-1234567 고객의 계약서를 요약해 줘'],
  ['계좌번호', '110-123-456789 계좌로 입금 안내문 써 줘'],
  ['이메일', 'hong@example.com으로 보낼 안내 메일 써 줘'],
  ['일반 질문', '3분기 매출 자료를 분석해서 보고서로 써 줘'],
]
const STATE_ICONS = { pass: CircleCheck, changed: TriangleAlert, stopped: CircleX }

/** 적용하기 전의 설정으로 판정한다. 시험한 뒤에 설정을 바꾸면 결과도 바로 바뀐다 */
function TestCard({ teams, policy }: { teams: string[]; policy: Policy }) {
  const [question, setQuestion] = useState<Question>({ team: teams[0], text: SAMPLES[0][1], service: servicesOf(teams[0])[0] ?? '', alias: store.aliases[0]?.name ?? '', isOverBudget: false, isDown: false })
  const [isAsked, setIsAsked] = useState(false)
  function set(more: Partial<Question>) {
    setQuestion({ ...question, ...more })
    setIsAsked(false)
  }
  const result = isAsked ? tryPolicy(policy, store.aliases, allGuardrails(), store.keys.filter(isWorking), question) : null
  return (
    <section className="card policy-test" aria-label="시험 질문">
      <h2>시험 질문</h2>
      <p className="muted">이 정책을 사용할 때의 결과예요. 모델은 호출하지 않아요.</p>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          setIsAsked(true)
        }}
      >
        <div className="policy-samples" role="group" aria-label="질문 예시">
          {SAMPLES.map(([label, text]) => (
            <button key={label} type="button" onClick={() => set({ text })}>
              {label}
            </button>
          ))}
        </div>
        <label>
          질문
          <textarea required rows={2} maxLength={2000} value={question.text} onChange={(event) => set({ text: event.target.value })} />
        </label>
        {teams.length > 1 && (
          <label>
            팀
            <select value={question.team} onChange={(event) => set({ team: event.target.value, service: servicesOf(event.target.value)[0] ?? '' })}>
              {teams.map((team) => (
                <option key={team}>{team}</option>
              ))}
            </select>
          </label>
        )}
        <div className="policy-pair">
          <label>
            서비스
            <select value={question.service} onChange={(event) => set({ service: event.target.value })}>
              {servicesOf(question.team).map((service) => (
                <option key={service}>{service}</option>
              ))}
            </select>
          </label>
          <label>
            모델 별칭
            <select value={question.alias} onChange={(event) => set({ alias: event.target.value })}>
              {store.aliases.map(({ name }) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        </div>
        <div className="policy-if">
          <label>
            <input type="checkbox" checked={question.isOverBudget} onChange={(event) => set({ isOverBudget: event.target.checked })} />
            예산을 다 쓴 상황
          </label>
          <label>
            <input type="checkbox" checked={question.isDown} onChange={(event) => set({ isDown: event.target.checked })} />
            기본 모델 장애 상황
          </label>
        </div>
        <button className="primary">시험하기</button>
      </form>
      <div aria-live="polite">
        {result && (
          <>
            <ol className="policy-result">
              {result.steps.map(({ name, state, text }) => {
                const Icon = STATE_ICONS[state]
                return (
                  <li key={name} className={state}>
                    <Icon size={16} aria-hidden />
                    <span>{name}</span>
                    <span>{text}</span>
                  </li>
                )
              })}
            </ol>
            <p className="small muted">모델에 전송되는 내용</p>
            <blockquote>{result.sent ?? '없음'}</blockquote>
            {result.answeredBy && <p className="small muted">직원에게 보이는 모델 이름: {policy.showModel ? result.answeredBy : '숨김'}</p>}
          </>
        )}
      </div>
    </section>
  )
}
