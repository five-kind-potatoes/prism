import { type ReactNode, useState } from 'react'
import type { AgentRunSummary, McpCallLog } from './consoleApi'
import { ExportButton, filterFacts } from './ExportDialog'
import { msCell, usdCell } from './exportFile'
import { dayOf } from './format'
import { Nothing, personColumn, State, teamColumn, timeColumn, type Tone } from './RecordCells'
import { Choice, RecordFilters } from './RecordFilters'
import { type Column, type Sort, sortRows, SortTable, tableOf } from './SortTable'
import { type PickedTeam, TeamButton } from './TeamPicker'

/** 서버가 한 번에 주는 가장 많은 건수. mcp.py의 MAX_LOGS와 같아야 한다 */
export const MAX_LOGS = 2000
const PAGE_SIZE = 10

const STATUS: Record<string, [name: string, tone: Tone]> = {
  ok: ['완료', 'plain'],
  blocked_permission: ['권한 차단', 'bad'],
  blocked_guardrail: ['민감정보 차단', 'bad'],
  upstream_error: ['서버 오류', 'bad'],
  timeout: ['시간 초과', 'bad'],
  invalid_request: ['잘못된 요청', 'bad'],
}
const statusOf = (log: McpCallLog): [string, Tone] => STATUS[log.status] ?? [log.status, 'plain']
const foundIn = (log: McpCallLog) =>
  Object.entries(log.personal_info ?? {})
    .map(([kind, count]) => `${kind} ${count}`)
    .join(', ')

const CALL_COLUMNS: Column<McpCallLog>[] = [
  personColumn((log) => log.employee ?? log.user_id),
  teamColumn((log) => log.place),
  {
    name: '도구',
    value: (log) => `${log.server_name} ${log.tool_name}`,
    file: (log) => `${log.server_name} · ${log.tool_name}`,
    show: (log) => (
      <b className="two-lines" title={log.run_id ? `작업 ID ${log.run_id}` : undefined}>
        {log.server_name} · {log.tool_name}
      </b>
    ),
  },
  { name: '개인정보', size: 'c-found', value: (log) => foundIn(log) || null, show: (log) => (foundIn(log) ? <span className="two-lines">{foundIn(log)}</span> : <Nothing />) },
  { name: '걸린 시간', size: 'c-took', value: (log) => log.latency_ms, file: (log) => msCell(log.latency_ms), show: (log) => `${log.latency_ms.toLocaleString('ko-KR')}ms` },
  { name: '결과', size: 'c-result', value: (log) => statusOf(log)[0], show: (log) => <State tone={statusOf(log)[1]}>{statusOf(log)[0]}</State> },
  timeColumn((log) => log.created_at),
]

const runResult = (run: AgentRunSummary) => (run.blocked_calls > 0 ? '차단' : run.masked_calls > 0 ? '가림' : '완료')
const callsOf = (run: AgentRunSummary) => `LLM ${run.llm_calls}회 · MCP ${run.mcp_calls}회`
const RUN_COLUMNS: Column<AgentRunSummary>[] = [
  personColumn((run) => run.employee ?? run.user_id),
  teamColumn((run) => run.place),
  { name: '작업 ID', value: (run) => run.run_id, show: (run) => <span className="request-id two-lines">{run.run_id}</span> },
  { name: '호출 수', size: 'c-calls', value: (run) => run.llm_calls + run.mcp_calls, file: callsOf, show: callsOf },
  { name: '총 비용', size: 'c-cost', value: (run) => Number(run.total_cost_usd), file: (run) => usdCell(run.total_cost_usd), show: (run) => `$${Number(run.total_cost_usd).toFixed(5)}` },
  {
    name: '결과',
    size: 'c-result',
    value: runResult,
    file: (run) => [run.blocked_calls > 0 && `차단 ${run.blocked_calls}`, run.masked_calls > 0 && `가림 ${run.masked_calls}`].filter(Boolean).join(', ') || '완료',
    show: (run) => (
      <span className="run-states">
        {run.blocked_calls > 0 && <State tone="bad">차단 {run.blocked_calls}</State>}
        {run.masked_calls > 0 && <State tone="masked">가림 {run.masked_calls}</State>}
        {run.blocked_calls + run.masked_calls === 0 && <State tone="plain">완료</State>}
      </span>
    ),
  },
  timeColumn((run) => run.started_at),
]

/** 조회 줄과 표. 받아 온 기록 안에서 거른다 */
function Logs<T extends { place: string }>({ name, hint, rows, columns, resultOf, results, textOf, keyOf, atOf, onPick }: { name: string; hint: string; rows: T[]; columns: Column<T>[]; results: string[]; resultOf: (row: T) => string; textOf: (row: T) => (string | null)[]; keyOf: (row: T) => string; atOf: (row: T) => string; onPick?: (row: T) => void }): ReactNode {
  const [team, setTeam] = useState<PickedTeam | null>(null)
  const [result, setResult] = useState('')
  const [period, setPeriod] = useState({ start: '', end: '' })
  const [query, setQuery] = useState('')
  const sorting = useState<Sort | null>({ name: '시각', isDown: true })
  const words = query.trim().toLowerCase().split(/\s+/)
  const shown = rows.filter((row) => {
    const day = dayOf(atOf(row))
    if ((team && !team.names.includes(row.place)) || (result && resultOf(row) !== result)) return false
    if (day < period.start || (period.end && day > period.end)) return false
    const text = [row.place, resultOf(row), ...textOf(row)].join(' ').toLowerCase()
    return words.every((word) => text.includes(word))
  })
  return (
    <>
      <RecordFilters
        name={name}
        hint={hint}
        query={query}
        onQuery={setQuery}
        period={period}
        onPeriod={setPeriod}
        action={<ExportButton page={name} facts={filterFacts(period, team, ['결과', result], ['검색', query.trim()])} total={shown.length} hasPeople make={(limit) => ({ parts: [tableOf(name, columns, sortRows(shown, columns, sorting[0]).slice(0, limit))] })} />}
      >
        <TeamButton picked={team} onPick={setTeam} />
        <Choice name="결과" value={result} options={results} onPick={setResult} />
      </RecordFilters>
      {rows.length === MAX_LOGS && <p className="small muted">최근 {MAX_LOGS.toLocaleString('ko-KR')}건만 표시</p>}
      <div className="action-list by-mcp">
        {shown.length > 0 ? (
          <SortTable rows={shown} columns={columns} sorting={sorting} pageSize={PAGE_SIZE} search={[team?.name, result, period.start, period.end, query].join('|')} keyOf={keyOf} onPick={onPick} />
        ) : (
          <p className="muted home-empty">기록 없음</p>
        )}
      </div>
    </>
  )
}

export const McpCalls = ({ logs }: { logs: McpCallLog[] }) => (
  <Logs
    name="MCP 호출 기록"
    hint="직원, 서버, 도구, 작업 ID"
    rows={logs}
    columns={CALL_COLUMNS}
    results={Object.values(STATUS).map(([name]) => name)}
    resultOf={(log) => statusOf(log)[0]}
    textOf={(log) => [log.employee, log.user_id, log.service, log.server_name, log.tool_name, log.run_id, foundIn(log)]}
    keyOf={(log) => log.id}
    atOf={(log) => log.created_at}
  />
)

export const AgentRuns = ({ runs, onPick }: { runs: AgentRunSummary[]; onPick: (run: AgentRunSummary) => void }) => (
  <Logs
    name="에이전트 작업 기록"
    hint="직원, 작업 ID"
    rows={runs}
    columns={RUN_COLUMNS}
    results={['완료', '가림', '차단']}
    resultOf={runResult}
    textOf={(run) => [run.employee, run.user_id, run.run_id]}
    keyOf={(run) => run.run_id}
    atOf={(run) => run.started_at}
    onPick={onPick}
  />
)
