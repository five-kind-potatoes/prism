import { Bot, Database, FileText, History, Lock, ShieldCheck, UserRound } from 'lucide-react'
import { useState } from 'react'
import { ALIAS_PAGE } from './AliasPage'
import { ON_LIMIT } from './BudgetDialogs'
import { handedOut, toOrg } from './budgetMath'
import { BUDGET_PAGE } from './BudgetPage'
import { consoleApi, type PolicyBody, type PolicyBudget, type RouteChoice, type SavedPolicy, type Team } from './consoleApi'
import { dollars } from './format'
import { type Trial, TrialView } from './GuardDialogs'
import { ACTS, itemBody, sampleOf } from './guardExample'
import { ListHead, PickForm, RowButtons } from './CompanyRules'
import { useSend } from './KeyPage'
import { useLoad } from './load'
import { can, ifCan } from './login'
import { pageLink } from './menu'
import { bodyOf, guardDiffs, guardOf, GuardRows, membersOf, nextPolicy, PolicyFrame, type Result, Row, same, type Step } from './PolicyFrame'
import type { PolicyData } from './PolicyManage'
import { canAdd, COMPANY, FAST, FOLLOW, modelText, SMART } from './policyText'
import { tierOf } from './RouteLogPage'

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

export function PolicyEditor({ policy, data, onDone }: { policy: SavedPolicy; data: PolicyData; onDone: (message: string) => void }) {
  const { policies, applied, teams, aliases, guards, items, company } = data
  const before = bodyOf(policy)
  const [draft, setDraft] = useState(before)
  const [limit, setMoney] = useState<{ amount?: string; on_limit?: Team['on_limit']; low_cost_alias?: string }>({})
  const [picked, setPicked] = useState(2)
  const [isAdding, setIsAdding] = useState(false)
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
  const [nextGuard, nextAlias] = [nextPolicy(policy, draft.team_id, 'guard_mode', policies, applied), nextPolicy(policy, draft.team_id, 'alias_mode', policies, applied)]

  // 가드레일과 모델
  const isBlocked = (alias: string) => company.aliases.some((a) => a.alias === alias && !a.is_allowed)
  const aliasOf = (body: PolicyBody) => (alias: string) => !isBlocked(alias) && (body.alias_mode === 'all' || body.aliases.includes(alias))
  const checks = draft.guard_mode === 'follow' ? guardOf(nextGuard.guard_mode, nextGuard.guardrails.map(({ id }) => id), nextGuard.is_base) : guardOf(draft.guard_mode, draft.guardrail_ids, policy.is_base)
  const baseChecks = guardOf(base.guard_mode, base.guardrail_ids, true)
  const choices = guards.filter(({ name }) => canAdd(company, name))
  const allows = aliasOf(draft.alias_mode === 'follow' ? bodyOf(nextAlias) : draft)
  const usedGuards = choices.filter(({ id }) => checks(id))
  const usedAliases = aliases.map(({ alias }) => alias).filter(allows)
  const members = membersOf(guards, checks, items, company)
  const confidential = members.find(({ built }) => built === 'confidential')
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
  /** 적용할 수 없는 까닭. 없으면 빈 글 */
  function check() {
    const fail = (step: number, text: string) => {
      setPicked(step)
      return text
    }
    if (!draft.name.trim()) return '정책 이름 입력 필요'
    if (amount !== savedAmount && !(/^\d{1,7}(\.\d{1,6})?$/.test(amount) && Number(amount) <= 1_000_000)) return fail(1, '월 한도는 0~1,000,000 달러로 입력 필요')
    if (onLimit === 'downgrade' && !lowCost && !isWhole) return fail(1, '전환할 저비용 모델 선택 필요')
    if (draft.guard_mode === 'chosen' && !draft.guardrail_ids.length) return fail(2, '더할 가드레일 선택 필요')
    if (draft.alias_mode === 'chosen' && !usedAliases.length) return fail(3, '모델 1개 이상 허용 필요')
    return ''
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

  const allowed = (isOn: boolean) => (isOn ? '허용' : '막기')
  const modelsOf = (alias: string) => backups.data?.find(([name]) => name === alias)?.[1] ?? []
  const noteOf = (alias: string, model: string) => [tierOf(alias) === alias ? '' : tierOf(alias), model].filter(Boolean).join(' · ')
  const open = aliases.filter(({ alias }) => !isBlocked(alias))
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
      diffs: draft.guard_mode === 'follow' ? [] : guardDiffs(choices, checks, baseChecks),
      result: now ? { block: { text: '막음', tone: 'bad' } as const, mask: { text: '가림', tone: 'plain' } as const, pass: { text: '통과', tone: 'good' } as const }[now.guard.result.result] : undefined,
      show: () => (
        <GuardRows
          data={data}
          label="회사 기준에 더할 가드레일"
          isBase={policy.is_base}
          upper={nextGuard.name}
          mode={draft.guard_mode}
          checks={checks}
          onPick={(guard_mode, guardrail_ids) => change({ guard_mode, guardrail_ids })}
        />
      ),
    },
    {
      name: '기밀 판단',
      Icon: FileText,
      about: [seesGuards && (confidential ? '기밀 기록' : '기밀 안 봄'), allows(FAST) || allows(SMART) ? auto : `모델 ${usedAliases.length}개`].filter(Boolean).join(', '),
      diffs: draft.alias_mode === 'follow' ? [] : aliases.filter(({ alias }) => allows(alias) !== aliasOf(base)(alias)).map(({ alias }) => [alias, allowed(allows(alias)), allowed(aliasOf(base)(alias))]),
      result: now ? (isStopped ? SKIPPED : { text: `${secret}, ${routed}`, tone: score !== null && score <= SECRET_LINE && routed !== UNKNOWN ? 'good' : 'plain' }) : undefined,
      show: () => (
        <>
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
          </ul>
          <ListHead name="AI 모델" full={usedAliases.length === open.length && '허용된 모델 모두 추가됨'} onAdd={canEdit ? () => setIsAdding(true) : undefined} />
          <ul className="pol-rows">
            {aliases
              .filter(({ alias }) => isBlocked(alias) || allows(alias))
              .map(({ alias, model }) => (
                <Row key={alias} name={alias} note={noteOf(alias, model)}>
                  {isBlocked(alias) ? (
                    <b className="co-fixed">
                      <Lock size={14} aria-hidden /> 회사에서 막음
                    </b>
                  ) : (
                    <>
                      <b className="co-on">허용</b>
                      {canEdit && <RowButtons name={alias} locked={usedAliases.length === 1 && '모델 1개 이상 허용 필요'} onRemove={() => setAliases(usedAliases.filter((name) => name !== alias))} />}
                    </>
                  )}
                </Row>
              ))}
          </ul>
        </>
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
  const samples: [string, string][] = [...members.map((m): [string, string] => [m.name, sampleOf([m])]).filter(([, value]) => value), ['일반 질문', '연차 신청은 어떻게 해?'], ['어려운 일', '지난 분기 매출이 줄어든 원인을 비용, 가격, 고객 이탈로 나눠 분석하고 대응 방안을 비교해 줘']]
  return (
    <>
      <PolicyFrame
        policy={policy}
        policies={policies}
        teams={teams}
        draft={draft}
        saved={before}
        changes={changes}
        warnings={[...(hasBudget ? [`예산은 예산 배분에도 바로 반영${policy.is_on ? '' : ' (꺼진 정책도 같음)'}`] : []), ...(clash ? [`충돌: 전환할 모델(${clash})을 막음`] : [])]}
        error={error}
        setError={setError}
        steps={steps}
        picked={picked}
        onPick={setPicked}
        onChange={(more) => {
          if ('team_id' in more) setMoney({})
          change(more)
        }}
        onReset={() => {
          setDraft(before)
          setMoney({})
        }}
        check={check}
        onApply={(reason) => consoleApi.savePolicy(policy, { ...draft, name: draft.name.trim() }, hasBudget ? budget : undefined, reason)}
        onDone={onDone}
        trial={
          seesGuards && (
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
          )
        }
      />
      {isAdding && (
        <PickForm
          title="AI 모델 추가"
          rows={open.map(({ alias, model }) => ({ id: alias, name: alias, note: noteOf(alias, model) }))}
          picked={usedAliases}
          needed="모델 1개 이상 허용 필요"
          onClose={() => setIsAdding(false)}
          onSave={(names) => {
            setAliases(names)
            setIsAdding(false)
          }}
        />
      )}
    </>
  )
}
