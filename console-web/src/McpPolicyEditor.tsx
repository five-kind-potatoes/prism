import { History, Lock, Search, Server, ShieldCheck, Wrench } from 'lucide-react'
import { useState } from 'react'
import { ListHead, NoServer, RowButtons, ServerForm } from './CompanyRules'
import { type CompanyServer, consoleApi, type McpPermission, type PolicyBody, type PolicyMode, type SavedPolicy, type Team, type TrialResult } from './consoleApi'
import { ACTS, itemBody, type Member, sampleOf } from './guardExample'
import { useSend } from './KeyPage'
import { can } from './login'
import { bodyOf, type Diff, guardDiffs, guardOf, GuardRows, membersOf, nextPolicy, PolicyFrame, type Result, Row, same, type Step } from './PolicyFrame'
import type { PolicyData } from './PolicyManage'
import { canAdd, COMPANY, FOLLOW, openTools, type Tools, toolText, usableServers } from './policyText'

const RESULTS: Record<TrialResult['result'], Result> = { block: { text: '막음', tone: 'bad' }, mask: { text: '가림', tone: 'plain' }, pass: { text: '통과', tone: 'good' } }
const SKIPPED: Result = { text: '건너뜀', tone: 'plain' }
const PASSED: Result = { text: '허용', tone: 'good' }
const STOPPED: Result = { text: '막음', tone: 'bad' }

/** MCP 게이트웨이의 접근 권한에서 이 대상이 쓸 수 있게 열어 둔 것이 하나도 없는지 */
function isShut(server: CompanyServer, teamId: number | null, permissions: McpPermission[], teams: Team[]): boolean {
  const isUnder = (id: number | null): boolean => id !== null && (id === teamId || isUnder(teams.find((t) => t.id === id)?.parent_id ?? null))
  const mine = permissions.filter((p) => p.server_id === server.id)
  const own = mine.filter((p) => p.team_id !== null && (teamId === null || isUnder(p.team_id)))
  return ![...own, ...mine.filter((p) => p.team_id === null)].some((p) => p.enabled)
}

function Checked({ title, items, trial }: { title: string; items: Member[]; trial: TrialResult }) {
  const found = [...new Set(trial.parts.flatMap(({ item }) => (item === null ? [] : [items[item]])))]
  const { text, tone } = RESULTS[trial.result]
  return (
    <section>
      <div className="row co-found">
        <h3>{title}</h3>
        <span className={`pol-result ${tone}`}>{text}</span>
      </div>
      {found.length > 0 && (
        <ul className="pol-rows">
          {found.map((item) => (
            <Row key={item.id} name={item.name}>
              <b>{ACTS[item.act]}</b>
            </Row>
          ))}
        </ul>
      )}
      {trial.result !== 'block' && <blockquote>{trial.sent}</blockquote>}
    </section>
  )
}

/** MCP 정책 하나의 설정. 도구를 부를 때 지나가는 순서대로 보여 준다 */
export function McpPolicyEditor({ policy, data, onDone }: { policy: SavedPolicy; data: PolicyData; onDone: (message: string) => void }) {
  const { mcp: policies, mcpApplied: applied, permissions, teams, guards, items, company } = data
  const { servers } = company
  const before = bodyOf(policy)
  const [draft, setDraft] = useState(before)
  const [picked, setPicked] = useState(1)
  const [editing, setEditing] = useState<CompanyServer | null>(null)
  const [isAdding, setIsAdding] = useState(false)
  const { isSending, error, setError, send } = useSend()
  const canEdit = can('policy.edit')
  const seesGuards = can('guardrail.edit')
  const change = (more: Partial<PolicyBody>) => {
    setError('')
    setDraft({ ...draft, ...more })
  }
  const base = policies.find((p) => p.is_base)!
  const [nextTool, nextInput, nextResult] = (['tool_mode', 'guard_mode', 'result_mode'] as const).map((setting) => nextPolicy(policy, draft.team_id, setting, policies, applied))

  // 서버와 도구. 회사에서 허용한 것만 고른다
  const now: Tools = draft.tool_mode === 'follow' ? nextTool : draft
  const open = (server: CompanyServer, tools = now) => openTools(tools, server)
  // 보이는 수에서는 MCP 게이트웨이의 접근 권한에서 막은 도구도 뺀다. 고른 것을 저장할 때는 빼지 않는다
  const usable = usableServers(servers, draft.team_id, permissions, teams)
  const usableIn = (server: CompanyServer, tools = now) => openTools(tools, usable.find((s) => s.id === server.id)!) ?? []
  const isOut = (s: CompanyServer) => s.allowed?.length === 0
  const opened = servers.filter((s) => open(s))
  // 회사에서 막은 도구는 고를 수 없다
  const allowedOnly = (s: CompanyServer) => ({ ...s, tools: s.tools.filter((t) => s.allowed === null || s.allowed.includes(t.name)) })
  const rest = servers.filter((s) => !isOut(s) && !open(s)).map(allowedOnly).filter((s) => s.tools.length)
  const choose = (server: CompanyServer, names: string[]) => change({ tool_mode: 'chosen', tools: Object.fromEntries(servers.flatMap((s) => {
    const picked = s.id === server.id ? names : (open(s) ?? [])
    return picked.length ? [[s.id, picked]] : []
  })) })
  const setTools = (tool_mode: PolicyMode) => change({ tool_mode, tools: tool_mode === 'chosen' ? Object.fromEntries(servers.flatMap((s) => (open(s)?.length ? [[s.id, open(s)!]] : []))) : {} })
  const isFollowing = policy.is_base || draft.tool_mode === 'follow'
  const word = (isOn: boolean) => (isOn ? '허용' : '막기')
  const count = (s: CompanyServer, tools = now) => `${usableIn(s, tools).length}/${s.tools.length}`

  // 검사. 회사 기준은 언제나 검사하고 정책은 더하기만 한다
  const choices = guards.filter(({ name }) => canAdd(company, name))
  const checksOf = (mode: PolicyMode, ids: number[], isBase: boolean, upper: SavedPolicy, side: 'guard' | 'result') =>
    mode !== 'follow' ? guardOf(mode, ids, isBase) : side === 'guard' ? guardOf(upper.guard_mode, upper.guardrails.map(({ id }) => id), upper.is_base) : guardOf(upper.result_mode, upper.result_guardrails.map(({ id }) => id), upper.is_base)
  const checkStep = (name: string, side: 'guard' | 'result', Icon: Step['Icon']) => {
    const [mode, ids, upper, first] =
      side === 'guard' ? ([draft.guard_mode, draft.guardrail_ids, nextInput, guardOf(base.guard_mode, base.guardrails.map(({ id }) => id), true)] as const) : ([draft.result_mode, draft.result_guardrail_ids, nextResult, guardOf(base.result_mode, base.result_guardrails.map(({ id }) => id), true)] as const)
    const checks = checksOf(mode, ids, policy.is_base, upper, side)
    const added = choices.filter(({ id }) => checks(id)).length
    const members = membersOf(guards, checks, items, company)
    const step: Step = {
      name,
      Icon,
      about: added ? `${COMPANY} + ${added}개` : COMPANY,
      diffs: mode === 'follow' ? [] : guardDiffs(choices, checks, first),
      show: () => (
        <GuardRows
          data={data}
          label="회사 기준에 더할 가드레일"
          isBase={policy.is_base}
          upper={upper.name}
          mode={mode}
          checks={checks}
          trial={side === 'guard' ? { text: sentText, onText: setSent } : { text: cameText, onText: setCame }}
          members={members}
          onPick={(next, chosen) => change(side === 'guard' ? { guard_mode: next, guardrail_ids: chosen } : { result_mode: next, result_guardrail_ids: chosen })}
        />
      ),
    }
    return { step, members }
  }
  const [input, result] = [checkStep('입력 검사', 'guard', ShieldCheck), checkStep('결과 검사', 'result', Search)]

  const changes = [
    draft.name.trim() !== before.name && '이름',
    draft.team_id !== before.team_id && '적용 대상',
    draft.is_first !== before.is_first && '우선권',
    (draft.tool_mode !== before.tool_mode || Object.keys({ ...draft.tools, ...before.tools }).some((id) => !same(draft.tools[Number(id)] ?? [], before.tools[Number(id)] ?? []))) && '서버와 도구',
    (draft.guard_mode !== before.guard_mode || !same(draft.guardrail_ids, before.guardrail_ids)) && '입력 검사',
    (draft.result_mode !== before.result_mode || !same(draft.result_guardrail_ids, before.result_guardrail_ids)) && '결과 검사',
  ].filter((text) => text !== false)
  function check() {
    if (!draft.name.trim()) return '정책 이름 입력 필요'
    for (const [step, mode, ids] of [[2, draft.guard_mode, draft.guardrail_ids], [3, draft.result_mode, draft.result_guardrail_ids]] as const) {
      if (mode !== 'chosen' || ids.length) continue
      setPicked(step)
      return '더할 가드레일 선택 필요'
    }
    return ''
  }

  // 시험. 도구는 부르지 않고, 적은 글을 보낼 값과 돌려받은 결과로 검사만 해 본다
  const [tool, setTool] = useState('')
  const key = tool || (servers.flatMap((s) => s.tools.map((t) => `${s.id}/${t.name}`))[0] ?? '')
  const target = servers.find((s) => s.id === Number(key.split('/')[0]))
  const toolName = key.slice(key.indexOf('/') + 1)
  const [sent, setSent] = useState<string | null>(null)
  const [came, setCame] = useState<string | null>(null)
  const sentText = sent ?? sampleOf(input.members.slice(0, 1))
  const cameText = came ?? sampleOf(result.members.slice(0, 1))
  const allOf = JSON.stringify([key, sentText, cameText, now.tool_mode, now.tools, ...[input, result].map(({ members }) => members.map((m) => [itemBody(m), m.act]))])
  const [trial, setTrial] = useState<{ key: string; input: TrialResult | null; result: TrialResult | null } | null>(null)
  const tried = trial?.key === allOf ? trial : null
  const hasServer = !target || open(target) !== null
  const hasTool = !target || usableIn(target).includes(toolName)
  const test = () =>
    void send(async () => {
      const look = (text: string, members: Member[]) => (text.trim() && members.length ? consoleApi.tryGuardrail(text, members.map((m) => ({ ...itemBody(m), action: m.act }))) : Promise.resolve(null))
      const first = hasTool ? await look(sentText, input.members) : null
      const second = hasTool && first?.result !== 'block' ? await look(cameText, result.members) : null
      setTrial({ key: allOf, input: first, result: second })
    })
  const shownResult = (one: TrialResult | null | undefined) => (tried ? (one ? RESULTS[one.result] : SKIPPED) : undefined)

  const closeForm = () => {
    setEditing(null)
    setIsAdding(false)
  }
  /** 고른 서버. 서버 블록과 도구 블록이 같은 목록을 보여 주고, 아래의 작은 글만 다르다 */
  const rows = (noteOf: (server: CompanyServer) => string) =>
    servers.length ? (
      <>
        <ListHead name="MCP 서버" full={!rest.length && '허용된 서버 모두 추가됨'} onAdd={canEdit ? () => setIsAdding(true) : undefined} />
        <ul className="pol-rows">
          {!servers.some((s) => isOut(s) || open(s)) && <li className="muted">고른 서버 없음</li>}
          {servers
            .filter((s) => isOut(s) || open(s))
            .map((s) => (
              <li key={s.id}>
                <span>
                  {s.name}
                  <span className="muted co-tools">{noteOf(s)}</span>
                </span>
                {isOut(s) ? (
                  <b className="co-fixed">
                    <Lock size={14} aria-hidden /> 회사에서 막음
                  </b>
                ) : (
                  <>
                    <b className="co-on">{s.tools.length ? count(s) : '전체'}</b>
                    {canEdit && <RowButtons name={s.name} onEdit={s.tools.length ? () => setEditing(s) : undefined} onRemove={() => choose(s, [])} />}
                  </>
                )}
              </li>
            ))}
        </ul>
      </>
    ) : (
      <NoServer />
    )
  const steps: Step[] = [
    {
      name: '서버',
      Icon: Server,
      about: servers.length ? `${opened.length}/${servers.length}개 허용` : '등록된 서버 없음',
      diffs: isFollowing ? [] : servers.filter((s) => !open(s) !== !open(s, base)).map((s): Diff => [s.name, word(!!open(s)), word(!!open(s, base))]),
      result: tried && target ? (hasServer ? PASSED : STOPPED) : undefined,
      show: () => rows((s) => [!s.tools.length && '받은 도구 목록 없음', !isOut(s) && can('model.view') && isShut(s, draft.team_id, permissions, teams) && 'MCP 게이트웨이 접근 권한 없음'].filter(Boolean).join(' · ')),
    },
    {
      name: '도구',
      Icon: Wrench,
      about: servers.length ? toolText(now, usable) : '등록된 서버 없음',
      diffs: isFollowing ? [] : servers.filter((s) => !same(open(s) ?? [], open(s, base) ?? [])).map((s): Diff => [s.name, count(s), count(s, base)]),
      result: tried && target ? (!hasServer ? SKIPPED : hasTool ? PASSED : STOPPED) : undefined,
      show: () =>
        servers.length ? (
          <>
            <ul className="pol-rows">
              <Row name="쓸 수 있는 도구">
                <select aria-label="쓸 수 있는 도구" disabled={!canEdit} value={draft.tool_mode} onChange={(event) => setTools(event.target.value as PolicyMode)}>
                  {!policy.is_base && (
                    <option value="follow">
                      {FOLLOW} ({nextTool.name})
                    </option>
                  )}
                  <option value="all">허용된 도구 전체</option>
                  <option value="chosen">직접 선택</option>
                </select>
              </Row>
            </ul>
            {rows((s) => usableIn(s).join(', '))}
          </>
        ) : (
          <NoServer />
        ),
    },
    { ...input.step, result: shownResult(tried?.input) },
    { ...result.step, result: shownResult(tried?.result) },
    {
      name: '기록',
      Icon: History,
      about: '고정',
      diffs: [],
      isLocked: true,
      show: () => (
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
    <>
      <PolicyFrame
        policy={policy}
        policies={policies}
        teams={teams}
        draft={draft}
        saved={before}
        changes={changes}
        error={error}
        setError={setError}
        steps={steps}
        picked={picked}
        onPick={setPicked}
        onChange={change}
        onReset={() => setDraft(before)}
        check={check}
        onApply={(reason) => consoleApi.savePolicy(policy, { ...draft, name: draft.name.trim() }, undefined, reason)}
        onDone={onDone}
        trial={
          seesGuards && (
            <section className="card pol-panel" aria-label="시험 호출">
              <h2>시험 호출</h2>
              <form
                className="co-try"
                onSubmit={(event) => {
                  event.preventDefault()
                  test()
                }}
              >
                {target && (
                  <label>
                    도구
                    <select value={key} onChange={(event) => setTool(event.target.value)}>
                      {servers.map((s) => (
                        <optgroup key={s.id} label={s.name}>
                          {s.tools.map((t) => (
                            <option key={t.name} value={`${s.id}/${t.name}`}>
                              {s.name} {t.name}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                  </label>
                )}
                <label>
                  보낼 값
                  <textarea rows={2} maxLength={2000} value={sentText} onChange={(event) => setSent(event.target.value)} />
                </label>
                <label>
                  돌려받은 결과
                  <textarea rows={2} maxLength={2000} value={cameText} onChange={(event) => setCame(event.target.value)} />
                </label>
                <button className="primary" disabled={isSending || !(sentText.trim() || cameText.trim())}>
                  {isSending ? '시험 중' : '시험하기'}
                </button>
              </form>
              <div className="pol-scroll pol-trial" role="region" aria-label="시험 결과" aria-live="polite" tabIndex={0}>
                {tried && !hasTool && <p className="co-no">{target && open(target)?.includes(toolName) ? '접근 권한에서 막은 도구' : target && openTools({ tool_mode: 'all', tools: {} }, target)?.includes(toolName) ? '이 정책에서 막은 도구' : '회사에서 막은 도구'}</p>}
                {tried?.input && <Checked title="도구에 보낼 값" items={input.members} trial={tried.input} />}
                {tried?.result && <Checked title="AI에 돌려줄 결과" items={result.members} trial={tried.result} />}
              </div>
            </section>
          )
        }
      />
      {(editing || isAdding) && (
        <ServerForm
          servers={rest}
          server={editing ? allowedOnly(editing) : undefined}
          usable={usable}
          allowed={editing && (open(editing) ?? [])}
          onClose={closeForm}
          onSave={(server, names) => {
            choose(server, names ?? [])
            closeForm()
          }}
        />
      )}
    </>
  )
}
