import { ArrowRight, Bot, ChevronLeft, Database, FileText, History, Lock, type LucideIcon, Route as RouteIcon, Search, Server, ShieldCheck, Wrench } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { ApplyDialog, TargetButton } from '../src/PolicyDialogs'
import { ACT, ALL_TOOLS, type Checked, check, decides, type Edit, type Exception, exceptionsOf, GUARDS, guardNames, LEVELS, lineOf, type Llm, type Mcp, MODELS, nameOf, READ_TOOLS, type Route, routeText, SERVERS, TEAMS, toolKey, usd } from './data'
import type { Page } from './main'

type Diff = [name: string, mine: string, theirs: string]
type Result = { text: string; tone: 'bad' | 'good' | 'plain' }
type Step = { name: string; Icon: LucideIcon; about: string; diffs?: Diff[]; /** 다른 점의 제목과 견준 대상. 없으면 기본 정책과 견준다 */ label?: string; against?: string; /** 예산처럼 연동 값과 견주는 것 */ versus?: string; edit?: Edit; clash?: ReactNode; isLocked?: boolean; result?: Result; show: ReactNode }
const toggle = (list: string[], value: string, isOn: boolean) => (isOn ? [...list.filter((v) => v !== value), value] : list.filter((v) => v !== value))
const same = (a: string[] | null, b: string[] | null) => JSON.stringify(a && [...a].sort()) === JSON.stringify(b && [...b].sort())

export const Row = ({ name, note, children }: { name: ReactNode; note?: string; children: ReactNode }) => (
  <li>
    <span>
      {name}
      {note && <span className="muted">{note}</span>}
    </span>
    {children}
  </li>
)
const Select = ({ label, value, options, disabled, onPick }: { label: string; value: string; options: [string, string][]; disabled?: boolean; onPick: (value: string) => void }) => (
  <select aria-label={label} value={value} disabled={disabled} onChange={(event) => onPick(event.target.value)}>
    {options.map(([key, name]) => (
      <option key={key} value={key}>
        {name}
      </option>
    ))}
  </select>
)
const follow = (isBase: boolean | undefined, text: string): [string, string][] => (isBase ? [] : [['follow', `상위 정책 따름 (${text})`]])
const OF: Record<Checked['result'], Result> = { block: { text: '막음', tone: 'bad' }, mask: { text: '가림', tone: 'plain' }, log: { text: '기록', tone: 'plain' }, pass: { text: '통과', tone: 'good' } }
const SKIPPED: Result = { text: '건너뜀', tone: 'plain' }

const Fixed = ({ children }: { children: ReactNode }) => (
  <b className="co-fixed">
    <Lock size={16} aria-hidden /> {children}
  </b>
)
/** 회사 기준은 잠긴 채로 보여 주고, 팀은 나머지 가드레일을 더하기만 한다. null이면 상위 정책을 따른다 */
function GuardRows({ company, excepted = [], isBase, value, upper, onPick }: { company: string[]; excepted?: Exception[]; isBase?: boolean; value: string[] | null; upper: { name: string; ids: string[] }; onPick: (ids: string[] | null) => void }) {
  const ids = value ?? upper.ids
  return (
    <ul className="pol-rows">
      {GUARDS.filter((g) => company.includes(g.id)).map((g) => {
        const e = excepted.find((x) => x.guard === g.id)
        return (
          <Row key={g.id} name={g.name} note={g.items.map((i) => `${i.name} ${ACT[i.act]}`).join(', ')}>
            {e ? <b className="co-now">예외, {e.until}까지</b> : <Fixed>회사 기준</Fixed>}
          </Row>
        )
      })}
      <Row name="더할 가드레일">
        <Select label="더할 가드레일" value={value === null ? 'follow' : 'chosen'} options={[...follow(isBase, upper.name), ['chosen', '직접 선택']]} onPick={(mode) => onPick(mode === 'follow' ? null : ids)} />
      </Row>
      {GUARDS.filter((g) => !company.includes(g.id)).map((g) => (
        <Row key={g.id} name={g.name} note={g.items.map((i) => `${i.name} ${ACT[i.act]}`).join(', ')}>
          <Select label={`${g.name} 검사`} value={ids.includes(g.id) ? 'on' : 'off'} options={[['on', '더하기'], ['off', '안 함']]} onPick={(v) => onPick(toggle(ids, g.id, v === 'on'))} />
        </Row>
      ))}
    </ul>
  )
}
/** 회사 기준과 견준 것. 예외가 있으면 그것부터 보인다 */
const guardStep = (company: string[], excepted: Exception[], added: string[]): Pick<Step, 'diffs' | 'label' | 'against'> => ({
  label: excepted.length ? '회사 기준과 다름' : '회사 기준에 더함',
  against: '회사 기준',
  diffs: [
    ...excepted.map((e): Diff => [`${guardNames([e.guard])} 예외`, `안 함, ${e.until}까지`, '검사']),
    ...GUARDS.filter((g) => added.includes(g.id) && !company.includes(g.id)).map((g): Diff => [g.name, '검사', '없음']),
  ],
})

type FrameProps = { policy: Llm | Mcp; back: string; changes: string[]; warnings?: string[]; draft: { name: string; team: number | null; isFirst?: boolean }; onChange: (more: { name?: string; team?: number | null; isFirst?: boolean }) => void; onReset: () => void; onApply: (why: string) => void; onSwitch: (why: string) => void; steps: Step[]; trial: ReactNode; start: number }
function Frame({ policy, back, changes, warnings = [], draft, onChange, onReset, onApply, onSwitch, steps, trial, start }: FrameProps) {
  const [picked, setPicked] = useState(start)
  const [isApplying, setIsApplying] = useState(false)
  const [isSwitching, setIsSwitching] = useState(false)
  const step = steps[picked]
  return (
    <div className="pol">
      <section className="card pol-head" aria-label="정책 설정">
        <div className="pol-title">
          <a className="pol-back" href={back}>
            <ChevronLeft size={18} aria-hidden /> 정책 목록
          </a>
          <h2>정책 설정</h2>
        </div>
        <div className="pol-fields">
          <label className="pol-name">
            정책 이름
            <input maxLength={20} value={draft.name} onChange={(event) => onChange({ name: event.target.value })} />
          </label>
          <label>
            적용 대상
            <TargetButton teams={TEAMS} value={draft.team} disabled={policy.isBase} onPick={(team) => onChange({ team, isFirst: false })} />
          </label>
          {draft.team === null && !policy.isBase && (
            <label>
              우선권
              <Select label="우선권" value={draft.isFirst ? 'top' : 'last'} options={[['last', '팀 정책을 먼저 적용'], ['top', '모든 팀에 우선 적용']]} onPick={(v) => onChange({ isFirst: v === 'top' })} />
            </label>
          )}
          {policy.isBase ? (
            <b className="pol-on">항상 켜짐</b>
          ) : (
            <button className="pol-switch" role="switch" aria-checked={policy.isOn} aria-label={`${policy.name} 사용`} disabled={changes.length > 0} onClick={() => setIsSwitching(true)}>
              <i aria-hidden /> {policy.isOn ? '켜짐' : '꺼짐'}
            </button>
          )}
          <div className="pol-apply">
            <span className="muted">{changes.length ? `적용하지 않은 변경 ${changes.length}개` : '모두 적용됨'}</span>
            <button disabled={!changes.length} onClick={onReset}>
              되돌리기
            </button>
            <button className="primary" disabled={!changes.length} onClick={() => setIsApplying(true)}>
              적용하기
            </button>
          </div>
        </div>
      </section>
      <ol className={`pol-flow co-steps-${steps.length}`} aria-label="지나가는 순서">
        {steps.map(({ name, Icon, about, diffs = [], label, versus, clash, isLocked, result }, i) => (
          <li key={name}>
            <button aria-pressed={i === picked} className={isLocked ? 'pol-fixed' : undefined} onClick={() => setPicked(i)}>
              <span className="pol-no">
                {i + 1}
                {clash ? <span className="pol-bad">충돌 1</span> : isLocked && <Lock size={16} aria-label="고정" />}
              </span>
              <Icon size={28} strokeWidth={1.6} aria-hidden />
              <b>{name}</b>
              <span className="muted">{about}</span>
              {(versus || diffs.length > 0) && (
                <span className="pol-diff">
                  <b>{versus ? '연동 값과 다름' : (label ?? '기본 정책과 다름')}</b>
                  {versus ?? diffs.map(([what]) => what).join(', ')}
                </span>
              )}
              {result && <span className={`pol-result ${result.tone}`}>{result.text}</span>}
            </button>
            {i < steps.length - 1 && <ArrowRight size={24} aria-hidden />}
          </li>
        ))}
      </ol>
      <div className="pol-two">
        <section className="card pol-panel" aria-label="블록 설정">
          <h2>{step.name} 설정</h2>
          <div className="pol-scroll" key={picked} tabIndex={0} role="region" aria-label={`${step.name} 설정`}>
            {step.clash && <div className="pol-clash">{step.clash}</div>}
            {(step.diffs?.length || step.versus) && (
              <div className="pol-diffs">
                <b>{step.versus ? '연동 값과 다름' : (step.label ?? '기본 정책과 다름')}</b>
                {step.diffs?.map(([name, mine, theirs]) => (
                  <div key={name}>
                    <b>{name}</b>
                    <span>
                      {step.versus ? '지금' : '이 정책'}: {mine}
                    </span>
                    <span>
                      {step.versus ? '연동' : (step.against ?? '기본 정책')}: {theirs}
                    </span>
                  </div>
                ))}
                {step.edit && (
                  <p>
                    {step.edit.by}, {step.edit.at}, {step.edit.why}
                  </p>
                )}
              </div>
            )}
            {step.show}
          </div>
        </section>
        {trial}
      </div>
      {isSwitching && (
        <ApplyDialog
          policy={policy.name}
          changes={[policy.isOn ? '끄기' : '켜기']}
          warnings={[]}
          onClose={() => setIsSwitching(false)}
          onApply={async (why) => {
            setIsSwitching(false)
            onSwitch(why)
          }}
        />
      )}
      {isApplying && (
        <ApplyDialog
          policy={policy.name}
          changes={changes}
          warnings={warnings}
          onClose={() => setIsApplying(false)}
          onApply={async (why) => {
            setIsApplying(false)
            onApply(why)
          }}
        />
      )}
    </div>
  )
}

const Found = ({ title, checked }: { title: string; checked: Checked }) => (
  <>
    <div className="row co-found">
      <b>{title}</b>
      <span className={`pol-result ${OF[checked.result].tone}`}>{OF[checked.result].text}</span>
    </div>
    <ul className="pol-rows co-tight">
      {checked.found.map((f) => (
        <Row key={f.name} name={f.name}>
          <b>{ACT[f.act]}</b>
        </Row>
      ))}
    </ul>
    {checked.result !== 'block' && <blockquote>{checked.sent}</blockquote>}
  </>
)
const PROMPT = { none: '저장 안 함', rewritten: '바꿔 쓴 문장만', raw: '원문' }

export function LlmEditor({ policy, state, update, toast }: Page & { policy: Llm }) {
  const [draft, setDraft] = useState(policy)
  const [money, setMoney] = useState<{ now?: string; onLimit?: 'block' | 'downgrade' | 'notify'; low?: string }>({})
  const [text, setText] = useState(GUARDS[0].items[2].sample)
  const [tried, setTried] = useState<string | null>(null)
  const change = (more: Partial<Llm>) => setDraft({ ...draft, ...more })
  const base = state.llm.find((p) => p.isBase)!
  const line = lineOf(state.llm.filter((p) => p.id !== policy.id && (p.isBase || p.team !== draft.team)), draft.team).filter((p) => p.id !== policy.id)
  const rest = line.length ? line : [base]
  const up = { guards: decides(rest, 'guards'), route: decides(rest, 'route'), models: decides(rest, 'models') }
  const { guards: rule, models: allowed } = state.company
  const added = draft.guards ?? up.guards.guards!
  const excepted = exceptionsOf(state, draft.team)
  // 실제로 검사하는 것: 회사 기준에서 승인된 예외를 빼고, 팀이 더한 것을 넣는다
  const guards = [...rule.filter((id) => !excepted.some((e) => e.guard === id)), ...added.filter((id) => !rule.includes(id))]
  const route = draft.route ?? up.route.route!
  const models = (draft.models ?? up.models.models!).filter((m) => allowed.includes(m))
  const teamId = draft.team ?? 1
  const saved = state.budgets[teamId]
  const isLocked = state.company.budget === 'lock'
  const now = money.now ?? String(saved.now)
  const onLimit = money.onLimit ?? saved.onLimit
  const low = money.low ?? saved.low
  const amount = Number(now) || 0
  const hasMoney = amount !== saved.now || onLimit !== saved.onLimit || low !== saved.low
  const changes = [draft.name !== policy.name && '이름', draft.team !== policy.team && '적용 대상', !!draft.isFirst !== !!policy.isFirst && '우선권', hasMoney && '예산', !same(draft.guards, policy.guards) && '가드레일', JSON.stringify(draft.route) !== JSON.stringify(policy.route) && '라우팅', !same(draft.models, policy.models) && '사용 모델'].filter((t) => t !== false)
  const needs = route.mode === 'auto' ? ['prism-fast', 'prism-smart'] : [route.mode]
  const blocked = needs.find((m) => !models.includes(m)) ?? (onLimit === 'downgrade' && low && !models.includes(low) ? low : undefined)
  const key = JSON.stringify([text, guards, route, models])
  const result = tried === key ? check(text, guards) : null
  const secret = result?.found.some((f) => f.name === '기밀 질문')
  const isHard = /분석|비교|원인|이유/.test(text)
  const tier = route.mode === 'auto' ? (isHard ? 'prism-smart' : 'prism-fast') : route.mode
  const stopped = result?.result === 'block'
  const wordResult = result && OF[result.result === 'log' ? 'pass' : result.result]
  const after = (r: Result) => (result ? (stopped ? SKIPPED : r) : undefined)
  const setRoute = (more: Partial<Route>) => change({ route: { ...route, ...more } })
  const aliasText = (names: string[]) => (names.length === allowed.length ? '허용된 모델 전체' : `${names.length}개 허용`)
  const samples: [string, string][] = [...GUARDS.filter((g) => guards.includes(g.id)).flatMap((g) => g.items.map((i): [string, string] => [i.name, i.sample])), ['일반 질문', '연차 신청은 어떻게 해?'], ['어려운 일', '지난 분기 고객 이탈 원인을 분석해줘']]
  const steps: Step[] = [
    {
      name: '예산',
      Icon: Database,
      about: `월 ${usd(amount)}`,
      versus: amount !== saved.synced ? `연동 ${usd(saved.synced)}` : undefined,
      diffs: amount !== saved.synced ? [['월 예산', usd(amount), usd(saved.synced)]] : [],
      edit: hasMoney ? undefined : saved.edit,
      result: result ? { text: `${usd(amount - saved.used)} 남음`, tone: 'good' } : undefined,
      show: (
        <ul className="pol-rows">
          <Row name={`${nameOf(teamId)} 월 한도`} note={isLocked ? '재무 시스템에서만 변경' : `이번 달 ${usd(saved.used)} 사용`}>
            <label className="pol-money">
              {isLocked && <Lock size={16} aria-label="고정" />}
              <input aria-label="월 한도" inputMode="numeric" disabled={isLocked} value={now} onChange={(event) => setMoney({ ...money, now: event.target.value.replace(/\D/g, '').slice(0, 7) })} /> 달러
            </label>
          </Row>
          <Row name="한도를 다 쓰면">
            <Select label="한도를 다 쓰면" value={onLimit} options={[['block', '차단'], ['downgrade', '저비용 모델로 전환'], ['notify', '알림만']]} onPick={(v) => setMoney({ ...money, onLimit: v as typeof onLimit, low: v === 'downgrade' ? low || 'prism-fast' : '' })} />
          </Row>
          {onLimit === 'downgrade' && (
            <Row name="전환할 모델" note="한도의 80%부터">
              <Select label="전환할 모델" value={low} options={MODELS.map((m) => [m.alias, m.alias])} onPick={(v) => setMoney({ ...money, low: v })} />
            </Row>
          )}
          <Row name="수정 방식">
            <a href="#company">{isLocked ? '연동 값으로 고정' : '관리자 수정 허용'}</a>
          </Row>
        </ul>
      ),
    },
    {
      name: '가드레일',
      Icon: ShieldCheck,
      about: `${GUARDS.length}개 중 ${guards.length}개 검사`,
      ...guardStep(rule, excepted, added),
      edit: excepted[0]?.edit ?? (draft.guards && same(draft.guards, policy.guards) ? policy.edit : undefined),
      result: wordResult ?? undefined,
      show: <GuardRows company={rule} excepted={excepted} isBase={policy.isBase} value={draft.guards} upper={{ name: up.guards.name, ids: up.guards.guards! }} onPick={(ids) => change({ guards: ids })} />,
    },
    {
      name: '기밀 판단',
      Icon: FileText,
      about: guards.includes('secret') ? '70점 초과 기록' : '안 함',
      result: after(guards.includes('secret') ? (secret ? { text: '기밀 83점', tone: 'plain' } : { text: '기밀 아님', tone: 'good' }) : { text: '판단 안 함', tone: 'plain' }),
      show: (
        <ul className="pol-rows">
          <Row name="기밀 판단" note="가드레일의 회사 기밀과 같은 값">
            {excepted.some((e) => e.guard === 'secret') ? (
              <b className="co-now">예외, {excepted.find((e) => e.guard === 'secret')!.until}까지</b>
            ) : rule.includes('secret') ? (
              <Fixed>회사 기준</Fixed>
            ) : (
              <Select label="기밀 판단" value={guards.includes('secret') ? 'on' : 'off'} options={[['on', '함'], ['off', '안 함']]} onPick={(v) => change({ guards: toggle(added, 'secret', v === 'on') })} />
            )}
          </Row>
          <Row name="기밀로 보면">
            <b>기록</b>
          </Row>
          <Row name="기준 점수">
            <b>70점 초과</b>
          </Row>
        </ul>
      ),
    },
    {
      name: '라우팅',
      Icon: RouteIcon,
      about: routeText(route),
      diffs: !policy.isBase && draft.route && routeText(draft.route) !== routeText(base.route!) ? [['라우팅', routeText(draft.route), routeText(base.route!)]] : [],
      edit: JSON.stringify(draft.route) === JSON.stringify(policy.route) ? policy.edit : undefined,
      result: after({ text: tier === 'prism-fast' ? '저비용' : '고성능', tone: 'good' }),
      show: (
        <ul className="pol-rows">
          <Row name="모델 고르기">
            <Select
              label="모델 고르기"
              value={draft.route ? route.mode : 'follow'}
              options={[...follow(policy.isBase, up.route.name), ['auto', '난이도별 자동'], ['prism-fast', '저비용만'], ['prism-smart', '고성능만']]}
              onPick={(v) => (v === 'follow' ? change({ route: null }) : setRoute({ mode: v as Route['mode'] }))}
            />
          </Row>
          <Row name="비용과 품질" note={route.mode === 'auto' ? undefined : '난이도별 자동일 때 적용'}>
            <Select label="비용과 품질" disabled={route.mode !== 'auto'} value={String(route.level)} options={LEVELS.map((name, i) => [String(i), name])} onPick={(v) => setRoute({ level: Number(v) })} />
          </Row>
          <Row name="쉬운 질문">
            <b>{route.mode === 'prism-smart' ? 'prism-smart' : 'prism-fast'}</b>
          </Row>
          <Row name="어려운 질문">
            <b>{route.mode === 'prism-fast' ? 'prism-fast' : 'prism-smart'}</b>
          </Row>
        </ul>
      ),
    },
    {
      name: 'AI 부르기',
      Icon: Bot,
      about: aliasText(models),
      diffs: !policy.isBase && draft.models ? MODELS.filter((m) => models.includes(m.alias) !== base.models!.filter((x) => allowed.includes(x)).includes(m.alias)).map((m) => [m.alias, models.includes(m.alias) ? '허용' : '막기', base.models!.includes(m.alias) ? '허용' : '막기']) : [],
      edit: same(draft.models, policy.models) ? policy.edit : undefined,
      clash: blocked && (
        <>
          <span>{needs.includes(blocked) ? '라우팅에 쓸' : '한도 80%부터 전환할'} 모델({blocked})을 {allowed.includes(blocked) ? '이 정책이' : '회사 기준이'} 막음</span>
          {allowed.includes(blocked) ? (
            <button type="button" onClick={() => change({ models: toggle(models, blocked, true) })}>
              {blocked} 허용
            </button>
          ) : (
            <a href="#company">회사 기준 보기</a>
          )}
        </>
      ),
      result: after({ text: models.includes(tier) ? tier : '막힌 모델', tone: models.includes(tier) ? 'good' : 'bad' }),
      show: (
        <ul className="pol-rows">
          <Row name="사용 모델">
            <Select label="사용 모델" value={draft.models === null ? 'follow' : models.length === allowed.length ? 'all' : 'chosen'} options={[...follow(policy.isBase, up.models.name), ['all', '허용된 모델 전체'], ['chosen', '직접 선택']]} onPick={(v) => change({ models: v === 'follow' ? null : v === 'all' ? allowed : models })} />
          </Row>
          {MODELS.map((m) => (
            <Row key={m.alias} name={m.alias} note={m.backup ? `${m.model}, 예비 ${m.backup}` : m.model}>
              {!allowed.includes(m.alias) ? <Fixed>회사에서 막음</Fixed> : <Select label={`${m.alias} 허용`} value={models.includes(m.alias) ? 'on' : 'off'} options={[['on', '허용'], ['off', '막기']]} onPick={(v) => change({ models: toggle(models, m.alias, v === 'on') })} />}
            </Row>
          ))}
        </ul>
      ),
    },
    {
      name: '기록',
      Icon: History,
      about: `프롬프트 ${PROMPT[state.company.prompt]}`,
      isLocked: true,
      result: result ? { text: '기록', tone: 'plain' } : undefined,
      show: (
        <ul className="pol-rows">
          <Row name="프롬프트 저장" note="전사 정책">
            <a href="#company">{PROMPT[state.company.prompt]}</a>
          </Row>
          <Row name="항상 기록">
            <b>직원, 시각, 모델, 비용</b>
          </Row>
        </ul>
      ),
    },
  ]
  return (
    <Frame
      policy={policy}
      back="#llm"
      start={1}
      draft={draft}
      steps={steps}
      changes={changes}
      warnings={[...(hasMoney ? ['예산은 예산 배분에도 바로 반영'] : []), ...(blocked ? [`충돌: ${blocked}을 막음`] : [])]}
      onChange={(more) => {
        if (more.team !== undefined) setMoney({})
        change(more)
      }}
      onReset={() => (setDraft(policy), setMoney({}))}
      onSwitch={(why) => update((s) => ({ ...s, llm: s.llm.map((p) => (p.id === policy.id ? { ...p, isOn: !p.isOn } : !policy.isOn && !p.isBase && p.team === policy.team ? { ...p, isOn: false } : p)) }), { what: policy.name, text: policy.isOn ? '끄기' : '켜기', why })}
      onApply={(why) => {
        const edit = { by: '관리자', at: '방금', why }
        update(
          (s) => ({ ...s, llm: s.llm.map((p) => (p.id === policy.id ? { ...draft, edit } : p)), budgets: hasMoney ? { ...s.budgets, [teamId]: { ...saved, now: amount, onLimit, low, edit: amount === saved.synced ? undefined : amount === saved.now ? saved.edit : edit } } : s.budgets }),
          { what: draft.name, text: changes.join(', '), why },
        )
        toast('적용 완료')
      }}
      trial={
        <section className="card pol-panel" aria-label="시험 질문">
          <h2>시험 질문</h2>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              setTried(key)
            }}
          >
            <div className="pol-samples">
              {samples.map(([name, value]) => (
                <button key={name} type="button" onClick={() => setText(value)}>
                  {name}
                </button>
              ))}
            </div>
            <label htmlFor="llm-try">질문</label>
            <textarea id="llm-try" rows={3} maxLength={2000} value={text} onChange={(event) => setText(event.target.value)} />
            <button className="primary" disabled={!text.trim()}>
              시험하기
            </button>
          </form>
          <div className="pol-scroll pol-trial" role="region" aria-label="시험 결과" aria-live="polite" tabIndex={0}>
            {result && <Found title={stopped ? 'AI에 보내지 않음' : 'AI에 보낼 문장'} checked={result} />}
          </div>
        </section>
      }
    />
  )
}

export function McpEditor({ policy, state, update, toast }: Page & { policy: Mcp }) {
  const [draft, setDraft] = useState(policy)
  const [pick, setPick] = useState('notion/search')
  const findTool = (k: string) => SERVERS.flatMap((s) => s.tools.filter((t) => toolKey(s.id, t.name) === k))[0]
  const [text, setText] = useState(findTool('notion/search').input)
  const [tried, setTried] = useState<string | null>(null)
  const change = (more: Partial<Mcp>) => setDraft({ ...draft, ...more })
  const base = state.mcp.find((p) => p.isBase)!
  const line = lineOf(state.mcp.filter((p) => p.id !== policy.id && (p.isBase || p.team !== draft.team)), draft.team)
  const rest = line.length ? line : [base]
  const up = { tools: decides(rest, 'tools'), input: decides(rest, 'input'), output: decides(rest, 'output') }
  const { guards: rule, tools: allowed } = state.company
  const tools = (draft.tools ?? up.tools.tools!).filter((k) => allowed.includes(k))
  const addedIn = draft.input ?? up.input.input!
  const addedOut = draft.output ?? up.output.output!
  const input = [...new Set([...rule, ...addedIn])]
  const output = [...new Set([...rule, ...addedOut])]
  const readable = READ_TOOLS.filter((k) => allowed.includes(k))
  const baseTools = base.tools!.filter((k) => allowed.includes(k))
  const keysOf = (server: string) => ALL_TOOLS.filter((k) => k.startsWith(`${server}/`))
  const open = SERVERS.filter((s) => keysOf(s.id).some((k) => tools.includes(k)))
  const mode = draft.tools === null ? 'follow' : same(tools, allowed) ? 'all' : same(tools, readable) ? 'read' : 'chosen'
  const toolsText = same(tools, allowed) ? '허용된 도구 전체' : same(tools, readable) ? '읽기만' : `${tools.length}/${ALL_TOOLS.length}개 허용`
  const changes = [draft.name !== policy.name && '이름', draft.team !== policy.team && '적용 대상', !!draft.isFirst !== !!policy.isFirst && '우선권', !same(draft.tools, policy.tools) && '서버와 도구', !same(draft.input, policy.input) && '입력 검사', !same(draft.output, policy.output) && '결과 검사'].filter((t) => t !== false)
  const baseOpen = SERVERS.filter((s) => keysOf(s.id).some((k) => baseTools.includes(k)))
  const key = JSON.stringify([pick, text, tools, input, output])
  const isTried = tried === key
  const serverId = pick.split('/')[0]
  const hasServer = open.some((s) => s.id === serverId)
  const hasTool = tools.includes(pick)
  const sent = isTried && hasTool ? check(text, input) : null
  const came = sent && sent.result !== 'block' ? check(findTool(pick).output, output) : null
  const toolEdit = same(draft.tools, policy.tools) ? policy.edit : undefined
  const steps: Step[] = [
    {
      name: '서버',
      Icon: Server,
      about: `${open.length}/${SERVERS.length}개 허용`,
      diffs: policy.isBase || !draft.tools ? [] : SERVERS.filter((s) => open.includes(s) !== baseOpen.includes(s)).map((s) => [s.name, open.includes(s) ? '허용' : '막기', baseOpen.includes(s) ? '허용' : '막기']),
      edit: toolEdit,
      result: isTried ? (hasServer ? { text: '허용', tone: 'good' } : { text: '막음', tone: 'bad' }) : undefined,
      show: (
        <ul className="pol-rows">
          {SERVERS.map((s) => (
            <Row key={s.id} name={s.name} note={`도구 ${keysOf(s.id).filter((k) => tools.includes(k)).length}/${s.tools.length}개`}>
              {!keysOf(s.id).some((k) => allowed.includes(k)) ? <Fixed>회사에서 막음</Fixed> : <Select label={`${s.name} 허용`} value={open.includes(s) ? 'on' : 'off'} options={[['on', '허용'], ['off', '막기']]} onPick={(v) => change({ tools: [...tools.filter((k) => !k.startsWith(`${s.id}/`)), ...(v === 'on' ? readable.filter((k) => k.startsWith(`${s.id}/`)) : [])] })} />}
            </Row>
          ))}
        </ul>
      ),
    },
    {
      name: '도구',
      Icon: Wrench,
      about: toolsText,
      diffs: policy.isBase || !draft.tools ? [] : SERVERS.flatMap((s) => s.tools.filter((t) => tools.includes(toolKey(s.id, t.name)) !== baseTools.includes(toolKey(s.id, t.name))).map((t): Diff => [t.about, tools.includes(toolKey(s.id, t.name)) ? '허용' : '막기', baseTools.includes(toolKey(s.id, t.name)) ? '허용' : '막기'])),
      edit: toolEdit,
      result: isTried ? (!hasServer ? SKIPPED : hasTool ? { text: '허용', tone: 'good' } : { text: '막음', tone: 'bad' }) : undefined,
      show: (
        <ul className="pol-rows">
          <Row name="쓸 수 있는 도구">
            <Select label="쓸 수 있는 도구" value={mode} options={[...follow(policy.isBase, up.tools.name), ['all', '허용된 도구 전체'], ['read', '읽기만'], ['chosen', '직접 선택']]} onPick={(v) => change({ tools: v === 'follow' ? null : v === 'all' ? allowed : v === 'read' ? readable : tools })} />
          </Row>
          {SERVERS.flatMap((s) =>
            s.tools.map((t) => {
              const k = toolKey(s.id, t.name)
              return (
                <Row key={k} name={<>{s.name} {t.about} {t.isWrite && <span className="co-kind">쓰기</span>}</>} note={t.name}>
                  {!allowed.includes(k) ? <Fixed>회사에서 막음</Fixed> : <Select label={`${s.name} ${t.about} 허용`} value={tools.includes(k) ? 'on' : 'off'} options={[['on', '허용'], ['off', '막기']]} onPick={(v) => change({ tools: toggle(tools, k, v === 'on') })} />}
                </Row>
              )
            }),
          )}
        </ul>
      ),
    },
    {
      name: '입력 검사',
      Icon: ShieldCheck,
      about: `${GUARDS.length}개 중 ${input.length}개 검사`,
      ...guardStep(rule, [], addedIn),
      edit: draft.input && same(draft.input, policy.input) ? policy.edit : undefined,
      result: isTried ? (sent ? OF[sent.result] : SKIPPED) : undefined,
      show: <GuardRows company={rule} isBase={policy.isBase} value={draft.input} upper={{ name: up.input.name, ids: up.input.input! }} onPick={(ids) => change({ input: ids })} />,
    },
    {
      name: '결과 검사',
      Icon: Search,
      about: `${GUARDS.length}개 중 ${output.length}개 검사`,
      ...guardStep(rule, [], addedOut),
      edit: draft.output && same(draft.output, policy.output) ? policy.edit : undefined,
      result: isTried ? (came ? OF[came.result] : SKIPPED) : undefined,
      show: <GuardRows company={rule} isBase={policy.isBase} value={draft.output} upper={{ name: up.output.name, ids: up.output.output! }} onPick={(ids) => change({ output: ids })} />,
    },
    {
      name: '기록',
      Icon: History,
      about: '고정',
      isLocked: true,
      result: isTried ? { text: '기록', tone: 'plain' } : undefined,
      show: (
        <ul className="pol-rows">
          <Row name="항상 기록">
            <b>직원, 시각, 서버, 도구, 결과</b>
          </Row>
          <Row name="보낸 값과 받은 결과">
            <b>저장 안 함</b>
          </Row>
        </ul>
      ),
    },
  ]
  return (
    <Frame
      policy={policy}
      back="#mcp"
      start={1}
      draft={draft}
      steps={steps}
      changes={changes}
      onChange={change}
      onReset={() => setDraft(policy)}
      onSwitch={(why) => update((s) => ({ ...s, mcp: s.mcp.map((p) => (p.id === policy.id ? { ...p, isOn: !p.isOn } : !policy.isOn && !p.isBase && p.team === policy.team ? { ...p, isOn: false } : p)) }), { what: policy.name, text: policy.isOn ? '끄기' : '켜기', why })}
      onApply={(why) => {
        update((s) => ({ ...s, mcp: s.mcp.map((p) => (p.id === policy.id ? { ...draft, edit: { by: '관리자', at: '방금', why } } : p)) }), { what: draft.name, text: changes.join(', '), why })
        toast('적용 완료')
      }}
      trial={
        <section className="card pol-panel" aria-label="시험 호출">
          <h2>시험 호출</h2>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              setTried(key)
            }}
          >
            <label htmlFor="tool">도구</label>
            <select
              id="tool"
              value={pick}
              onChange={(event) => {
                setPick(event.target.value)
                setText(findTool(event.target.value).input)
              }}
            >
              {SERVERS.map((s) => (
                <optgroup key={s.id} label={s.name}>
                  {s.tools.map((t) => (
                    <option key={t.name} value={toolKey(s.id, t.name)}>
                      {s.name} {t.about}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <label htmlFor="mcp-try">보낼 값</label>
            <textarea id="mcp-try" rows={3} maxLength={2000} value={text} onChange={(event) => setText(event.target.value)} />
            <button className="primary" disabled={!text.trim()}>
              시험하기
            </button>
          </form>
          <div className="pol-scroll pol-trial" role="region" aria-label="시험 결과" aria-live="polite" tabIndex={0}>
            {isTried && !hasTool && <p className="co-warn">{hasServer ? allowed.includes(pick) ? '이 정책에서 막은 도구' : '회사에서 막은 도구' : '이 정책에서 막은 서버'}</p>}
            {sent && <Found title={sent.result === 'block' ? '도구를 부르지 않음' : '도구에 보낼 값'} checked={sent} />}
            {came && <Found title={came.result === 'block' ? '결과를 돌려주지 않음' : '돌려줄 결과 (예시)'} checked={came} />}
          </div>
        </section>
      }
    />
  )
}
