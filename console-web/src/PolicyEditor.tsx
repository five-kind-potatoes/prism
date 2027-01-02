import { ArrowRight, Bot, ChevronLeft, Database, FileText, History, Lock, type LucideIcon, ShieldCheck, UserRound } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { ALIAS_PAGE } from './AliasPage'
import { ON_LIMIT } from './BudgetDialogs'
import { handedOut, toOrg } from './budgetMath'
import { BUDGET_PAGE } from './BudgetPage'
import { type CompanyPolicy, consoleApi, type PolicyBody, type PolicyBudget, type PolicyMode, type RouteChoice, type SavedGuardrail, type SavedPolicy, type Team } from './consoleApi'
import { dollars } from './format'
import { DeleteDialog, type Trial, TrialView } from './GuardDialogs'
import { ACTS, type Item, itemBody, type Member, sampleOf } from './guardExample'
import { useSend } from './KeyPage'
import { useLoad } from './load'
import { can, ifCan } from './login'
import { pageLink } from './menu'
import { GUARDRAIL_PAGE } from './PolicyGuardrails'
import { ApplyDialog, Failure, SwitchDialog, TargetButton } from './PolicyDialogs'
import type { PolicyData } from './PolicyManage'
import { canAdd, COMPANY, FAST, FOLLOW, isCompanyGuard, modelText, POLICY_PAGE, SMART } from './policyText'
import { tierOf } from './RouteLogPage'

const bodyOf = (p: SavedPolicy): PolicyBody => ({ name: p.name, team_id: p.team_id, is_first: p.is_first, guard_mode: p.guard_mode, guardrail_ids: p.guardrails.map(({ id }) => id), alias_mode: p.alias_mode, aliases: p.aliases })
const toggle = <T,>(list: T[], value: T, isOn: boolean) => (isOn ? [...list, value] : list.filter((other) => other !== value))
const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((value) => b.includes(value))
const STRENGTH = ['block', 'mask', 'log'] as const

/** 회사 기준의 검사 대상에, 고른 가드레일에서 팀이 더할 수 있는 것을 더한다. 게이트웨이처럼 여러 곳에 있으면 가장 강한 처리를 쓴다 */
function membersOf(guards: SavedGuardrail[], added: (id: number) => boolean, items: Item[], company: CompanyPolicy): Member[] {
  const modeOf = (id: number) => company.items.find((i) => i.id === id)?.mode
  const picked = guards.flatMap((g) => g.items.filter(({ id }) => modeOf(id) === 'always' || (modeOf(id) === 'team' && added(g.id))))
  return items.flatMap((item) => {
    const [first] = picked.filter(({ id }) => id === item.id).sort((a, b) => STRENGTH.indexOf(a.action) - STRENGTH.indexOf(b.action))
    return first ? [{ ...item, act: first.action }] : []
  })
}

/** 예산을 고칠 조직. 전 직원이면 맨 위 조직이고, 맨 위 조직이 여럿이면 없다 */
function useBudget(teamId: number | null, { teams, usage }: PolicyData) {
  const orgs = teams.flatMap((team) => {
    const found = usage.find((u) => u.team_id === team.id)
    return found ? [toOrg(team, found, [], [])] : []
  })
  const tops = orgs.filter(({ parent_id }) => !orgs.some(({ id }) => id === parent_id))
  const org = teamId === null ? (tops.length === 1 ? tops[0] : undefined) : orgs.find(({ id }) => id === teamId)
  const isWhole = teamId === null || org?.usage.org_budget_usd != null
  return { org, isWhole, sum: org ? handedOut(org, orgs) : 0 }
}
const money = (usd: string | null) => (usd === null ? '' : String(Number(usd)))

/** 기밀 점수가 이것을 넘으면 기밀로 센다. 게이트웨이의 confidentialLine과 같다 */
const SECRET_LINE = 0.7
/** 라우터가 꺼져 있을 때 */
const UNKNOWN = '난이도 모름'

type Diff = [name: string, mine: string, theirs: string]
type Result = { text: string; tone: 'bad' | 'good' | 'plain' }
type Step = { name: string; Icon: LucideIcon; about: string; diffs: Diff[]; clashes?: number; isLocked?: boolean; result?: Result; show: () => ReactNode }

const Row = ({ name, note, children }: { name: string; note?: string; children: ReactNode }) => (
  <li>
    <span>
      {name}
      {note && <span className="muted">{note}</span>}
    </span>
    {children}
  </li>
)

export function PolicyEditor({ policy, data, onDone }: { policy: SavedPolicy; data: PolicyData; onDone: (message: string) => void }) {
  const { policies, applied, teams, aliases, guards, items, company } = data
  const before = bodyOf(policy)
  const [draft, setDraft] = useState(before)
  const [limit, setMoney] = useState<{ amount?: string; on_limit?: Team['on_limit']; low_cost_alias?: string }>({})
  const [picked, setPicked] = useState(2)
  const [dialog, setDialog] = useState<'apply' | 'delete' | 'switch' | null>(null)
  const [trial, setTrial] = useState<{ key: string; guard: Trial; route: RouteChoice | null } | null>(null)
  const { isSending, error, setError, send } = useSend()
  const backups = useLoad(() => ifCan('model.view', () => Promise.all(aliases.map(async ({ alias }) => [alias, (await consoleApi.fallbacks(alias)).find((f) => f.task_name === '')?.models ?? []] as const)), []))
  const canEdit = can('policy.edit')
  const seesGuards = can('guardrail.edit')
  const change = (more: Partial<PolicyBody>) => {
    setError('')
    setDraft({ ...draft, ...more })
  }
  const base = bodyOf(policies.find((p) => p.is_base)!)
  // 이 정책에서 정하지 않은 설정을 대신 정하는 정책. 순서는 서버가 정한 그대로 쓴다
  const next = (setting: 'guard_mode' | 'alias_mode') => {
    const line = applied.find((a) => a.team_id === draft.team_id)?.policy_ids ?? []
    // 켜면 꺼질 같은 대상의 정책은 건너뛴다
    return line.flatMap((id) => policies.filter((p) => p.id === id)).find((p) => p.id !== policy.id && p[setting] !== 'follow' && (p.is_base || p.team_id !== draft.team_id)) ?? policies.find((p) => p.is_base)!
  }
  const [nextGuard, nextAlias] = [next('guard_mode'), next('alias_mode')]

  // 가드레일과 모델
  // 기본 정책의 all은 회사 기준에 더한 것이 없다는 뜻이다
  const guardOf = (body: PolicyBody, isBase: boolean) => (id: number) => (body.guard_mode === 'all' ? !isBase : body.guardrail_ids.includes(id))
  const isBlocked = (alias: string) => company.aliases.some((a) => a.alias === alias && !a.is_allowed)
  const aliasOf = (body: PolicyBody) => (alias: string) => !isBlocked(alias) && (body.alias_mode === 'all' || body.aliases.includes(alias))
  const checks = draft.guard_mode === 'follow' ? guardOf(bodyOf(nextGuard), nextGuard.is_base) : guardOf(draft, policy.is_base)
  const baseChecks = guardOf(base, true)
  const choices = guards.filter(({ name }) => canAdd(company, name))
  const allows = aliasOf(draft.alias_mode === 'follow' ? bodyOf(nextAlias) : draft)
  const usedGuards = choices.filter(({ id }) => checks(id))
  const usedAliases = aliases.map(({ alias }) => alias).filter(allows)
  const members = membersOf(guards, checks, items, company)
  const confidential = members.find(({ built }) => built === 'confidential')
  const setGuards = (guardrail_ids: number[]) => change(policy.is_base && !guardrail_ids.length ? { guard_mode: 'all', guardrail_ids } : { guard_mode: 'chosen', guardrail_ids })
  const setAliases = (names: string[]) => change({ alias_mode: 'chosen', aliases: names })
  const answer = draft.alias_mode !== 'chosen' ? draft.alias_mode : draft.aliases.length === 1 && [FAST, SMART].includes(draft.aliases[0]) ? draft.aliases[0] : 'chosen'
  const auto = allows(FAST) && allows(SMART) ? '난이도별 선택' : allows(FAST) ? `${tierOf(FAST)}만` : allows(SMART) ? `${tierOf(SMART)}만` : '사용 불가'

  // 예산. 정책에 저장하지 않고 예산 화면과 같은 값을 고친다
  const { org, isWhole, sum } = useBudget(draft.team_id, data)
  const isOwn = org !== undefined && can('budget.total', org.id) && canEdit
  const isLocked = org?.team.is_budget_locked ?? false
  const savedAmount = org ? money(isWhole ? org.usage.org_budget_usd : org.usage.monthly_budget_usd) : ''
  const amount = limit.amount ?? savedAmount
  const onLimit = limit.on_limit ?? org?.team.on_limit ?? 'block'
  const lowCost = limit.low_cost_alias ?? org?.team.low_cost_alias ?? ''
  const budget: PolicyBudget = {
    ...(amount !== savedAmount && { [isWhole ? 'org_budget_usd' : 'monthly_budget_usd']: amount }),
    ...(org && onLimit !== org.team.on_limit && { on_limit: onLimit }),
    ...(org && onLimit === 'downgrade' && lowCost !== (org.team.low_cost_alias ?? '') && { low_cost_alias: lowCost }),
  }
  const hasBudget = Object.keys(budget).length > 0
  // 예산을 많이 쓰면 바꿀 모델을 정책이 막으면, 게이트웨이는 원래 모델을 계속 쓴다
  const clash = org && !isWhole && onLimit === 'downgrade' && lowCost && !allows(lowCost) ? lowCost : null

  const changes = [
    draft.name.trim() !== before.name && '이름',
    draft.team_id !== before.team_id && '적용 대상',
    draft.is_first !== before.is_first && '우선권',
    hasBudget && '예산',
    (draft.guard_mode !== before.guard_mode || !same(draft.guardrail_ids, before.guardrail_ids)) && '가드레일',
    (draft.alias_mode !== before.alias_mode || !same(draft.aliases, before.aliases)) && '사용 모델',
  ].filter((text) => text !== false)
  const old = policy.is_on && draft.team_id !== policy.team_id ? policies.find((p) => p.is_on && !p.is_base && p.id !== policy.id && p.team_id === draft.team_id) : undefined
  function apply() {
    const fail = (step: number, text: string) => {
      setPicked(step)
      setError(text)
    }
    if (!draft.name.trim()) return setError('정책 이름 입력 필요')
    if (amount !== savedAmount && !(/^\d{1,7}(\.\d{1,6})?$/.test(amount) && Number(amount) <= 1_000_000)) return fail(1, '월 한도는 0~1,000,000 달러로 입력 필요')
    if (onLimit === 'downgrade' && !lowCost && !isWhole) return fail(1, '전환할 저비용 모델 선택 필요')
    if (draft.guard_mode === 'chosen' && !draft.guardrail_ids.length) return fail(2, '더할 가드레일 선택 필요')
    if (draft.alias_mode === 'chosen' && !usedAliases.length) return fail(3, '모델 1개 이상 허용 필요')
    setDialog('apply')
  }
  function copy() {
    const names = policies.map(({ name }) => name)
    const end = (n: number) => (n === 1 ? ' 복사' : ` 복사 ${n}`)
    let n = 1
    while (names.includes(policy.name.slice(0, 20 - end(n).length) + end(n))) n += 1
    void send(async () => {
      const { id } = await consoleApi.createPolicy({ ...before, name: policy.name.slice(0, 20 - end(n).length) + end(n) })
      location.assign(pageLink(POLICY_PAGE, id))
    })
  }

  // 시험 결과는 문장이나 설정을 바꾸면 맞지 않아 지운다
  const keyOf = (text: string) => JSON.stringify([text, members.map((m) => [itemBody(m), m.act]), usedAliases])
  const [sentence, setSentence] = useState<string | null>(null)
  const text = sentence ?? sampleOf(members.slice(0, 1))
  const now = trial?.key === keyOf(text) ? trial : null
  const isStopped = now?.guard.result.result === 'block'
  const test = () =>
    void send(async () => {
      const key = keyOf(text)
      const result = await consoleApi.tryGuardrail(
        text,
        members.map((m) => ({ ...itemBody(m), action: m.act })),
      )
      const asks = result.result !== 'block' && allows(FAST) && allows(SMART) && can('model.view')
      // 라우터가 꺼져 있어도 검사 결과는 보여 준다
      const route = asks ? await consoleApi.testRoute(text).catch(() => null) : null
      setTrial({ key, guard: { items: members, result }, route })
    })
  const SKIPPED: Result = { text: '건너뜀', tone: 'plain' }
  const score = now?.guard.result.confidential ?? null
  const secret = !confidential ? '기밀 안 봄' : score === null ? '기밀 모름' : score > SECRET_LINE ? `기밀 ${Math.round(score * 100)}점` : '기밀 아님'
  const routed = now?.route ? tierOf(now.route.alias) : allows(FAST) && allows(SMART) ? UNKNOWN : auto

  const onOff = (isOn: boolean) => (isOn ? '더함' : '더하지 않음')
  const allowed = (isOn: boolean) => (isOn ? '허용' : '막기')
  const counts = (g: SavedGuardrail) => (seesGuards ? STRENGTH.flatMap((act) => (g.items.some((i) => i.action === act) ? [`${ACTS[act]} ${g.items.filter((i) => i.action === act).length}`] : [])).join(' · ') || '검사 대상 없음' : undefined)
  const modelsOf = (alias: string) => backups.data?.find(([name]) => name === alias)?.[1] ?? []
  const used = usedAliases.filter((alias) => modelsOf(alias).length).length

  const steps: Step[] = [
    {
      name: '사용자 확인',
      Icon: UserRound,
      about: '고정',
      diffs: [],
      isLocked: true,
      show: () => (
        <ul className="pol-rows">
          <Row name="직원">
            <b>로그인한 계정</b>
          </Row>
          <Row name="사내 AI 서비스">
            <b>Prism 키</b>
          </Row>
          <Row name="중지된 계정과 꺼진 키">
            <b>막음</b>
          </Row>
        </ul>
      ),
    },
    {
      name: '예산',
      Icon: Database,
      about: !can('budget.view') ? '조회 권한 없음' : org ? (amount ? `월 ${dollars(amount)}` : '한도 없음') : '조직별 한도',
      diffs: [],
      show: () =>
        !org ? (
          <p className="muted">{can('budget.view') ? '맨 위 조직이 여럿이라 예산 배분에서 변경' : '조회 권한 없음'}</p>
        ) : (
          <ul className="pol-rows">
            <Row name={`${org.name} 월 한도`} note={`이번 달 ${dollars(org.used)} 사용${isWhole ? ' · 아래 조직 포함' : ''}`}>
              <label className="pol-money">
                <input aria-label="월 한도" inputMode="decimal" disabled={!isOwn || isLocked} value={amount} placeholder={isWhole ? `합계 ${Number(sum)}` : ''} onChange={(event) => (setError(''), setMoney({ ...limit, amount: event.target.value.trim() }))} /> 달러
              </label>
            </Row>
            {isLocked && (
              <Row name="한도 변경">
                <b>재무 시스템에서만 가능</b>
              </Row>
            )}
            {!isWhole && (
              <Row name="한도를 다 쓰면">
                <select aria-label="한도를 다 쓰면" disabled={!isOwn} value={onLimit} onChange={(event) => (setError(''), setMoney({ ...limit, on_limit: event.target.value as Team['on_limit'] }))}>
                  {Object.entries(ON_LIMIT).map(([value, [label]]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </Row>
            )}
            {!isWhole && onLimit === 'downgrade' && (
              <Row name="전환할 모델" note="한도의 80%부터">
                <select aria-label="전환할 모델" disabled={!isOwn} value={lowCost} onChange={(event) => (setError(''), setMoney({ ...limit, low_cost_alias: event.target.value }))}>
                  <option value="">선택</option>
                  {aliases.map(({ alias }) => (
                    <option key={alias}>{alias}</option>
                  ))}
                </select>
              </Row>
            )}
            {!isWhole && (
              <Row name="분당 한도">
                <b>
                  {org.team.requests_per_minute.toLocaleString()}회 · {org.team.tokens_per_minute.toLocaleString()}토큰
                </b>
              </Row>
            )}
            <li className="pol-more">
              <a href={pageLink(BUDGET_PAGE)}>예산 배분</a>
            </li>
          </ul>
        ),
    },
    {
      name: '금지어 검사',
      Icon: ShieldCheck,
      about: usedGuards.length ? `${COMPANY} + ${usedGuards.length}개` : COMPANY,
      diffs: draft.guard_mode === 'follow' ? [] : choices.filter(({ id }) => checks(id) !== baseChecks(id)).map(({ id, name }) => [name, onOff(checks(id)), onOff(baseChecks(id))]),
      result: now ? { block: { text: '막음', tone: 'bad' } as const, mask: { text: '가림', tone: 'plain' } as const, pass: { text: '통과', tone: 'good' } as const }[now.guard.result.result] : undefined,
      show: () => (
        <ul className="pol-rows">
          <Row name="회사 기준에 더할 가드레일">
            <select aria-label="회사 기준에 더할 가드레일" disabled={!canEdit} value={draft.guard_mode} onChange={(event) => change({ guard_mode: event.target.value as PolicyMode, guardrail_ids: event.target.value === 'chosen' ? usedGuards.map(({ id }) => id) : [] })}>
              {!policy.is_base && (
                <option value="follow">
                  {FOLLOW} ({nextGuard.name})
                </option>
              )}
              <option value="all">{policy.is_base ? '없음' : '전체'}</option>
              <option value="chosen" disabled={!choices.length}>
                직접 선택
              </option>
            </select>
          </Row>
          {guards.map((g) => (
            <Row key={g.id} name={g.name} note={choices.includes(g) ? company.items.filter((i) => i.mode === 'team' && i.guardrails.includes(g.name)).map((i) => i.name).join(', ') : counts(g)}>
              {choices.includes(g) ? (
                <select aria-label={`${g.name} 더하기`} disabled={!canEdit} value={onOff(checks(g.id))} onChange={(event) => setGuards(toggle(usedGuards.map(({ id }) => id).filter((id) => id !== g.id), g.id, event.target.value === onOff(true)))}>
                  <option>{onOff(true)}</option>
                  <option>{onOff(false)}</option>
                </select>
              ) : (
                <b className={isCompanyGuard(company, g.name) ? 'co-fixed' : 'muted'}>
                  {isCompanyGuard(company, g.name) ? (
                    <>
                      <Lock size={14} aria-hidden /> {COMPANY}
                    </>
                  ) : (
                    '회사 기준에서 뺌'
                  )}
                </b>
              )}
            </Row>
          ))}
          {seesGuards && (
            <li className="pol-more">
              <a href={pageLink(GUARDRAIL_PAGE)}>+ 가드레일·금지어 추가</a>
            </li>
          )}
        </ul>
      ),
    },
    {
      name: '기밀 판단',
      Icon: FileText,
      about: [seesGuards && (confidential ? '기밀 기록' : '기밀 안 봄'), allows(FAST) || allows(SMART) ? auto : `모델 ${usedAliases.length}개`].filter(Boolean).join(', '),
      diffs: draft.alias_mode === 'follow' ? [] : aliases.filter(({ alias }) => allows(alias) !== aliasOf(base)(alias)).map(({ alias }) => [alias, allowed(allows(alias)), allowed(aliasOf(base)(alias))]),
      result: now ? (isStopped ? SKIPPED : { text: `${secret}, ${routed}`, tone: score !== null && score <= SECRET_LINE && routed !== UNKNOWN ? 'good' : 'plain' }) : undefined,
      show: () => (
        <ul className="pol-rows">
          {seesGuards && (
            <Row name="기밀 질문" note={confidential ? undefined : '가드레일에 기밀 질문 없음'}>
              <b>{confidential ? ACTS[confidential.act] : '판단 안 함'}</b>
            </Row>
          )}
          <Row name="답변에 쓸 모델" note={`자동 선택: ${auto}`}>
            <select
              aria-label="답변에 쓸 모델"
              disabled={!canEdit}
              value={answer}
              onChange={({ target: { value } }) => (value === 'follow' || value === 'all' ? change({ alias_mode: value, aliases: [] }) : setAliases(value === 'chosen' ? usedAliases : [value]))}
            >
              {!policy.is_base && (
                <option value="follow">
                  {FOLLOW} ({modelText(nextAlias)})
                </option>
              )}
              <option value="all">전체</option>
              {[FAST, SMART]
                .filter((alias) => !isBlocked(alias) && aliases.some((a) => a.alias === alias))
                .map((alias) => (
                  <option key={alias} value={alias}>
                    {tierOf(alias)}만
                  </option>
                ))}
              <option value="chosen">직접 선택</option>
            </select>
          </Row>
          {aliases.map(({ alias, model }) => (
            <Row key={alias} name={alias} note={[tierOf(alias) === alias ? '' : tierOf(alias), model].filter(Boolean).join(' · ')}>
              {isBlocked(alias) ? (
                <b className="co-fixed">
                  <Lock size={14} aria-hidden /> 회사에서 막음
                </b>
              ) : (
                <select aria-label={`${alias} 허용`} disabled={!canEdit} value={allowed(allows(alias))} onChange={(event) => setAliases(toggle(usedAliases.filter((name) => name !== alias), alias, event.target.value === '허용'))}>
                  <option>허용</option>
                  <option>막기</option>
                </select>
              )}
            </Row>
          ))}
        </ul>
      ),
    },
    {
      name: 'AI 부르기',
      Icon: Bot,
      about: !can('model.view') ? `모델 ${usedAliases.length}개` : backups.data ? (used ? `예비 모델 있음 ${used}/${usedAliases.length}` : '예비 모델 없음') : '',
      diffs: [],
      clashes: clash ? 1 : 0,
      result: now ? (isStopped ? SKIPPED : { text: '시험에서 안 부름', tone: 'plain' }) : undefined,
      show: () => (
        <>
          {clash && (
            <div className="pol-clash">
              <span>한도 80%부터 전환할 모델({clash})을 {isBlocked(clash) ? '회사' : '이 정책'}에서 막음</span>
              {canEdit && !isBlocked(clash) && (
                <button type="button" onClick={() => setAliases([...usedAliases, clash])}>
                  {clash} 허용
                </button>
              )}
            </div>
          )}
          <ul className="pol-rows">
            {aliases
              .filter(({ alias }) => allows(alias))
              .map(({ alias, model }) => (
                <Row key={alias} name={alias} note={model}>
                  <b>{!can('model.view') ? '조회 권한 없음' : backups.error ? '불러오기 실패' : !backups.data ? '불러오는 중' : modelsOf(alias).length ? `예비: ${modelsOf(alias).map((m) => m.model).join(' → ')}` : '예비 없음'}</b>
                </Row>
              ))}
            {can('model.view') && (
              <li className="pol-more">
                <a href={pageLink(ALIAS_PAGE)}>예비 모델 변경</a>
              </li>
            )}
          </ul>
        </>
      ),
    },
    {
      name: '기록',
      Icon: History,
      about: '고정',
      diffs: [],
      isLocked: true,
      show: () => (
        <ul className="pol-rows">
          <Row name="가린 이름표">
            <b>답변에서 원래 값으로 되돌림</b>
          </Row>
          <Row name="비용">
            <b>쓴 만큼 부서 예산에서 뺌</b>
          </Row>
          <Row name="기록">
            <b>누가, 언제, 어느 모델, 얼마</b>
          </Row>
        </ul>
      ),
    },
  ]
  const step = steps[picked]
  const samples: [string, string][] = [...members.map((m): [string, string] => [m.name, sampleOf([m])]).filter(([, value]) => value), ['일반 질문', '연차 신청은 어떻게 해?'], ['어려운 일', '지난 분기 매출이 줄어든 원인을 비용, 가격, 고객 이탈로 나눠 분석하고 대응 방안을 비교해 줘']]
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
            <input maxLength={20} disabled={!canEdit} value={draft.name} onChange={(event) => change({ name: event.target.value })} />
          </label>
          <label>
            적용 대상
            <TargetButton
              teams={teams}
              value={draft.team_id}
              disabled={!canEdit || policy.is_base}
              onPick={(team_id) => {
                setMoney({})
                change({ team_id, is_first: team_id === null && draft.is_first })
              }}
            />
          </label>
          {draft.team_id === null && !policy.is_base && (
            <label>
              우선권
              <select disabled={!canEdit} value={draft.is_first ? 'top' : 'last'} onChange={(event) => change({ is_first: event.target.value === 'top' })}>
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
                    setDraft(before)
                    setMoney({})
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
        <Failure error={error} />
      </section>
      <ol className="pol-flow" aria-label="질문이 지나가는 순서">
        {steps.map(({ name, Icon, about, diffs, clashes, isLocked, result }, i) => (
          <li key={name}>
            <button aria-pressed={i === picked} className={isLocked ? 'pol-fixed' : undefined} onClick={() => setPicked(i)}>
              <span className="pol-no">
                {i + 1}
                {clashes ? <span className="pol-bad">충돌 {clashes}</span> : isLocked && <Lock size={16} aria-label="고정" />}
              </span>
              <Icon size={28} strokeWidth={1.6} aria-hidden />
              <b>{name}</b>
              <span className="muted">{about}</span>
              {diffs.length > 0 && (
                <span className="pol-diff">
                  <b>기본 정책과 다름</b>
                  {diffs.map(([what]) => what).join(', ')}
                </span>
              )}
              {result && <span className={`pol-result ${result.tone}`}>{result.text}</span>}
            </button>
            {i < steps.length - 1 && <ArrowRight size={24} aria-hidden />}
          </li>
        ))}
      </ol>
      <div className={seesGuards ? 'pol-two' : undefined}>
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
        {seesGuards && (
          <section className="card pol-panel" aria-label="시험 질문">
            <h2>시험 질문</h2>
            <form
              onSubmit={(event) => {
                event.preventDefault()
                test()
              }}
            >
              <div className="pol-samples">
                {samples.map(([name, value]) => (
                  <button key={name} type="button" onClick={() => setSentence(value)}>
                    {name}
                  </button>
                ))}
              </div>
              <label htmlFor="policy-try">질문</label>
              <textarea id="policy-try" rows={3} maxLength={2000} value={text} onChange={(event) => setSentence(event.target.value)} />
              <button className="primary" disabled={isSending || !text.trim() || !members.length}>
                {isSending ? '시험 중' : '시험하기'}
              </button>
            </form>
            <div className="pol-scroll pol-trial" role="region" aria-label="시험 결과" aria-live="polite" tabIndex={0}>
              {now && (
                <section className="rail-result">
                  <TrialView {...now.guard} />
                </section>
              )}
            </div>
          </section>
        )}
      </div>
      {dialog === 'apply' && (
        <ApplyDialog
          policy={policy.name}
          changes={changes}
          warnings={[...(old ? [`사용 중인 "${old.name}" 꺼짐`] : []), ...(hasBudget ? [`예산은 예산 배분에도 바로 반영${policy.is_on ? '' : ' (꺼진 정책도 같음)'}`] : []), ...(clash ? [`충돌: 전환할 모델(${clash})을 막음`] : [])]}
          onClose={() => setDialog(null)}
          onApply={async (reason) => {
            await consoleApi.savePolicy(policy, { ...draft, name: draft.name.trim() }, hasBudget ? budget : undefined, reason)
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
