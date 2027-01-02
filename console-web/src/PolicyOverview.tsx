import { Search, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { type AppliedPolicy, consoleApi, type SavedPolicy, type Team } from './consoleApi'
import { dollars, shortTime } from './format'
import { useLoad, Waiting } from './load'
import { can, ifCan } from './login'
import { pageLink } from './menu'
import { aliasText, budgetOfTeam, guardText, POLICY_HOME, POLICY_PAGE, problemsOf, shown as lastTab, toolText, usableServers } from './policyText'
import { Nothing } from './RecordCells'
import { Choice, useRowsThatFit } from './RecordFilters'
import { Title } from './SecurityKeys'
import { type Column, SortTable } from './SortTable'
import { type PickedTeam, TeamButton } from './TeamPicker'

export { POLICY_HOME }

type Row = AppliedPolicy & { /** 적용되는 순서대로 */ line: SavedPolicy[]; policy: SavedPolicy; guard: SavedPolicy; alias: SavedPolicy; budget: Team | undefined; /** MCP에서 쓸 수 있는 도구 */ tools: string }
const COLUMNS: Column<Row>[] = [
  { name: '부서', value: (row) => row.team, show: (row) => <b>{row.team}</b> },
  { name: '적용 정책', value: (row) => row.policy.name, show: (row) => <span className="two-lines">{row.line.map(({ name }) => name).join(' → ')}</span> },
  { name: '가드레일', value: (row) => guardText(row.guard), show: (row) => <span className="two-lines">{guardText(row.guard)}</span> },
  { name: '사용 모델', value: (row) => aliasText(row.alias), show: (row) => <span className="two-lines">{aliasText(row.alias)}</span> },
  { name: 'MCP 도구', value: (row) => row.tools, show: (row) => <span className="two-lines">{row.tools}</span> },
]
const BUDGET: Column<Row> = { name: '월 예산', size: 'c-budget', value: (row) => (row.budget ? budgetOfTeam(row.budget) : null), show: (row) => (row.budget ? dollars(budgetOfTeam(row.budget)) : <Nothing />) }

const load = async () => {
  const [llm, applied, mcp, mcpApplied, changes, teams, company, permissions] = await Promise.all([consoleApi.policies(), consoleApi.appliedPolicies(), consoleApi.policies('mcp'), consoleApi.appliedPolicies('mcp'), consoleApi.recentPolicyChanges(), consoleApi.teams(), consoleApi.companyPolicy(), ifCan('model.view', consoleApi.mcpPermissions, [])])
  const policies = [...llm, ...mcp]
  const find = (id: number | null) => policies.find((p) => p.id === id)
  const toolsFor = (teamId: number) => {
    const policy = find(mcpApplied.find((a) => a.team_id === teamId)?.tool_policy_id ?? null)
    return policy ? toolText(policy, usableServers(company.servers, teamId, permissions, teams)) : ''
  }
  const rows = applied.flatMap((a): Row[] => {
    const [policy, guard, alias] = [a.policy_ids[0], a.guard_policy_id, a.alias_policy_id].map(find)
    // 두 응답 사이에 바뀐 팀은 다음에 읽을 때 나온다
    return policy && guard && alias ? [{ ...a, line: a.policy_ids.flatMap((id) => find(id) ?? []), policy, guard, alias, budget: teams.find(({ id }) => id === a.team_id), tools: toolsFor(a.team_id) }] : []
  })
  return { policies, rows, changes, problems: problemsOf(policies, applied, teams, company) }
}

/** 팀마다 지금 어느 정책을 따르는지 보는 화면. 바꾸는 것은 정책관리에서 한다 */
export function PolicyOverview() {
  const loaded = useLoad(load)
  const { data } = loaded
  const [team, setTeam] = useState<PickedTeam | null>(null)
  const [policy, setPolicy] = useState('')
  const [query, setQuery] = useState('')
  const [pageSize, list] = useRowsThatFit()
  if (!data) return <Waiting {...loaded} />
  const { policies, rows, changes, problems } = data
  const isOwn = ({ policy }: Row) => policy.team_id !== null
  const word = query.trim().toLowerCase()
  const shown = rows.filter((row) => (!team || team.names.includes(row.team)) && (!policy || row.line.some(({ name }) => name === policy)) && [row.team, ...row.line.map(({ name }) => name), guardText(row.guard), aliasText(row.alias)].some((text) => text.toLowerCase().includes(word)))
  return (
    <>
      {loaded.error && <Waiting {...loaded} />}
      <dl className="card summary">
        <div>
          <dt>사용 중인 정책</dt>
          <dd>
            {policies.filter((p) => p.is_on).length}/{policies.length}개
          </dd>
        </div>
        <div>
          <dt>팀 정책 적용</dt>
          <dd>
            {rows.filter(isOwn).length}/{rows.length}팀
          </dd>
        </div>
        <div>
          <dt>확인 필요</dt>
          <dd>{problems.length}건</dd>
        </div>
      </dl>
      <div className="policy-home">
        <section className="card">
          <div className="card-head">
            <h2>지금 부서마다 적용되는 정책</h2>
          </div>
          <div className="action-filters" role="search">
            <TeamButton picked={team} onPick={setTeam} />
            <Choice name="정책" value={policy} options={[...new Set(rows.flatMap((row) => row.line.map(({ name }) => name)))]} onPick={setPolicy} />
            <div className="action-search">
              <Search size={16} aria-hidden />
              <input type="search" aria-label="팀별 적용 정책 검색" placeholder="부서, 정책, 모델" value={query} onChange={(event) => setQuery(event.target.value)} />
            </div>
          </div>
          <div ref={list} className="action-list by-policy-team">
            {shown.length === 0 ? (
              <p className="muted home-empty">조회 결과 없음</p>
            ) : (
              <SortTable rows={shown} columns={can('budget.view') ? [...COLUMNS, BUDGET] : COLUMNS} keyOf={(row) => String(row.team_id)} pageSize={pageSize} search={`${team?.name}/${policy}/${word}`} onPick={(row) => location.assign(pageLink(POLICY_PAGE, row.policy.id))} />
            )}
          </div>
        </section>
        <div className="policy-side">
          <section className="card">
            <div className="card-head">
              <h2>
                확인 필요 <span className="muted">{problems.length}</span>
              </h2>
            </div>
            {problems.length === 0 && <p className="muted home-empty">확인할 정책 없음</p>}
            <ul className="rows policy-lines" tabIndex={0} aria-label="확인 필요 목록">
              {problems.map(({ key, text, about, policy }) => (
                <li key={key}>
                  <a href={pageLink(POLICY_PAGE, policy)} onClick={() => (lastTab.tab = policy === undefined ? 'company' : 'llm')}>
                    <TriangleAlert size={16} aria-hidden />
                    <span>
                      <b>{text}</b>
                      <span>{about}</span>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
          <section className="card">
            <Title to={can('security_record.view') ? pageLink('감사/작업 기록') : undefined} hint="작업 기록 보기">
              바뀐 기록
            </Title>
            {changes.length === 0 && <p className="muted home-empty">변경 기록 없음</p>}
            <ul className="rows policy-lines" tabIndex={0} aria-label="바뀐 기록 목록">
              {changes.map((change) => (
                <li key={change.id}>
                  <div className="row">
                    <b>{change.policy}</b>
                    <span className="muted">{shortTime(change.created_at)}</span>
                  </div>
                  <span>{change.summary}</span>
                  <span className="muted">{[change.name, change.reason].filter(Boolean).join(' · ')}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </div>
    </>
  )
}
