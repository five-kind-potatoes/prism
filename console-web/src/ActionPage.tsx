import { Building2, Cpu, Download, FileClock, KeyRound, LogIn, type LucideIcon, Plug, Scale, ShieldCheck, Wallet } from 'lucide-react'
import { Fragment, useState } from 'react'
import { type AdminAction, consoleApi, type GuardrailRecord, type PolicyRecord, type SecurityReview } from './consoleApi'
import { ExportButton, filterFacts } from './ExportDialog'
import { dayLabel, dayOf, exactTime } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can, isAdmin } from './login'
import { pageLink } from './menu'
import { Nothing, personColumn, State, teamColumn, timeColumn } from './RecordCells'
import { Choice, RecordFilters, useRowsThatFit } from './RecordFilters'
import { Frame, Hits, useToast, whereLabel } from './SecurityDialog'
import { type Column, type Sort, sortRows, SortTable, tableOf } from './SortTable'
import { type PickedTeam, TeamButton } from './TeamPicker'

export const ACTION_PAGE = '감사/작업 기록'
/** 보안 기록만 고른 작업 기록 */
export const securityRecordsLink = pageLink(ACTION_PAGE, 'security')

/** 기록의 분류. 이름은 서버의 app/action_words.py가 정한다 */
const KINDS: [string, LucideIcon][] = [
  ['조직', Building2],
  ['로그인', LogIn],
  ['예산', Wallet],
  ['AI 모델', Cpu],
  ['Prism 키', KeyRound],
  ['MCP', Plug],
  ['보안', ShieldCheck],
  ['정책', Scale],
  ['내보내기', Download],
  ['기타', FileClock],
]
const ICONS = Object.fromEntries(KINDS)

const NO_TEAM = '소속 없음'

type Row = {
  key: string
  kind: string
  label: string
  target: string | null
  targetKind: string
  summary: string
  by: string
  /** 사번 */
  no: string | null
  /** 작업자의 부서 */
  team: string
  at: string
  result: '완료' | '실패' | '확인 불가'
  failure: string | null
  /** 상세 창에 보일 [이름, 값] */
  facts: [string, string][]
  /** 서버에 남은 원본 */
  action?: AdminAction
  review?: SecurityReview
}

const actionRow = (action: AdminAction): Row => ({
  key: `action-${action.id}`,
  kind: action.category,
  label: action.label,
  target: action.target,
  targetKind: action.target_kind,
  summary: action.summary,
  by: action.name,
  no: action.employee_no,
  team: action.team ?? NO_TEAM,
  at: action.created_at,
  result: action.status_code === null ? '확인 불가' : action.failure ? '실패' : '완료',
  failure: action.failure,
  facts: action.facts,
  action,
})

const line = (...words: (string | null)[]) => words.filter(Boolean).join(' · ')
const factsOf = (facts: [string, string | null][]) => facts.filter((fact): fact is [string, string] => Boolean(fact[1]))
const DONE = { kind: '보안', result: '완료', failure: null } as const

function reviewRow(review: SecurityReview): Row {
  const { id, task, result, reason } = review
  const isReopened = result === '다시 열기'
  const period = result === '계정 중지' ? (review.suspended_through ? `${dayLabel(review.suspended_through)}까지` : '직접 풀 때까지') : null
  return {
    ...DONE,
    key: `review-${id}`,
    label: isReopened ? '보안 처리 취소' : '보안 처리',
    target: task.title,
    targetKind: '보안총괄',
    summary: line(isReopened ? null : result, period, reason),
    by: review.name,
    no: review.employee_no,
    team: review.team ?? NO_TEAM,
    at: review.created_at,
    facts: factsOf([
      ['처리', isReopened ? null : result],
      ['중지 기간', period],
      ['사유', reason],
    ]),
    review,
  }
}

/** 예: 주소, 이메일 외 2 */
const short = (names: string[]) => names.slice(0, 2).join(', ') + (names.length > 2 ? ` 외 ${names.length - 2}` : '')

function policyRow({ id, policy, summary, reason, name, employee_no, team, created_at }: PolicyRecord): Row {
  const verb = summary.startsWith('끄기') ? '끄기' : { '새로 만듦': '추가', 켜기: '켜기', 삭제: '삭제' }[summary]
  // 다른 정책을 켜서 꺼졌으면 "끄기(새 정책 켜짐)"으로 남는다
  const change = verb ? (summary.match(/^끄기\((.*)\)$/s)?.[1] ?? null) : summary
  return { ...DONE, kind: '정책', key: `policy-${id}`, label: `정책 ${verb ?? '수정'}`, target: policy, targetKind: '정책', summary: line(change, reason), by: name, no: employee_no, team: team ?? NO_TEAM, at: created_at, facts: factsOf([['변경', change], ['사유', reason]]) }
}

/** 서버는 바꾼 내용을 한 줄로 남긴다. 예: 주소 추가, 이메일 추가 / 주소 변경: 분류, 찾을 값 / 새로 만듦 */
function guardRow({ id, guardrail_id, guardrail, summary, reason, name, employee_no, team, created_at }: GuardrailRecord): Row {
  const row = { ...DONE, key: `guard-${id}`, by: name, no: employee_no, team: team ?? NO_TEAM, at: created_at }
  if (guardrail_id === null) {
    const item = { ...row, targetKind: '검사 대상' }
    const edited = summary.match(/^(.*?) 변경: (.*)$/s)
    if (edited) return { ...item, label: '검사 대상 수정', target: edited[1], summary: line(edited[2], reason), facts: factsOf([['바꾼 항목', edited[2]], ['사유', reason]]) }
    const verb = summary.endsWith(' 삭제') ? '삭제' : '추가'
    const names = summary.replace(new RegExp(` ${verb}$`), '').split(` ${verb}, `)
    return { ...item, label: `검사 대상 ${verb}`, target: short(names), summary: reason ?? '', facts: factsOf([['검사 대상', names.length > 2 ? names.join(', ') : null], ['사유', reason]]) }
  }
  const label = { '새로 만듦': '가드레일 추가', 삭제: '가드레일 삭제' }[summary]
  const change = label ? null : summary
  return { ...row, label: label ?? '가드레일 수정', target: guardrail, targetKind: '가드레일', summary: line(change, reason), facts: factsOf([['변경', change], ['사유', reason]]) }
}

/** 보안 처리와 가드레일 변경은 따로 더 자세히 남는다 */
const isTwice = ({ path, failure, status_code }: AdminAction) => status_code !== null && !failure && /^\/(security\/reviews|guardrails|policies)(\/|$)/.test(path) && path !== '/guardrails/suggest'

/** 같은 일이 두 곳에 남으면 자세한 쪽만 보이고, 원본은 그 상세 창에 붙인다. 짝이 없는 기록은 그대로 둔다 */
function joinTwice(actions: AdminAction[], details: Row[]): Row[] {
  const twice = actions.filter(isTwice)
  const joined = new Set<AdminAction>()
  const rows = details.map((row) => {
    const at = Date.parse(row.at)
    // 요청을 먼저 적고 나서 처리한다. 최근 것부터라 처음 찾은 것이 바로 앞의 요청이다
    const action = twice.find((a) => a.employee_no === row.no && a.path.startsWith(row.review ? '/security/' : row.kind === '정책' ? '/policies' : '/guardrails') && Date.parse(a.created_at) <= at && at - Date.parse(a.created_at) < 10_000)
    if (action) joined.add(action)
    return { ...row, action }
  })
  return [...actions.filter((a) => !joined.has(a)).map(actionRow), ...rows].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
}

/** 보안 관리자는 보안 처리, 가드레일과 정책 변경만 본다 */
async function loadRows(): Promise<Row[]> {
  const [actions, reviews, changes, policies] = await Promise.all([can('action.view') ? consoleApi.adminActions() : [], consoleApi.securityReviews(), consoleApi.guardrailChanges(), consoleApi.policyChanges()])
  return joinTwice(actions, [...reviews.map(reviewRow), ...changes.map(guardRow), ...policies.map(policyRow)])
}

function KindTag({ kind }: { kind: string }) {
  const Icon = ICONS[kind] ?? FileClock
  return (
    <span className="tag action-kind">
      <Icon size={12} aria-hidden />
      {kind}
    </span>
  )
}

const COLUMNS: Column<Row>[] = [
  { name: '분류', size: 'c-kind', value: (row) => row.kind, show: (row) => <KindTag kind={row.kind} /> },
  personColumn((row) => row.by, '작업자'),
  teamColumn((row) => (row.team === NO_TEAM ? null : row.team)),
  {
    name: '작업',
    size: 'c-action',
    value: (row) => row.label,
    show: (row) => (
      <>
        <b>{row.label}</b>
        {/* 창이 좁아 결과 칸이 숨었을 때만 보인다 */}
        {row.failure && (
          <span className="action-failed">
            <State tone="bad">실패</State>
          </span>
        )}
      </>
    ),
  },
  { name: '대상', value: (row) => row.target, show: (row) => (row.target ? <span className="two-lines">{row.target}</span> : <Nothing />) },
  { name: '내용', size: 'c-note', value: (row) => row.summary || null, show: (row) => (row.summary ? <span className="two-lines">{row.summary}</span> : <Nothing />) },
  {
    name: '결과',
    size: 'c-result',
    value: (row) => row.result,
    file: (row) => (row.failure ? `${row.result} · ${row.failure}` : row.result),
    show: (row) => (
      <State tone={row.failure ? 'bad' : row.result === '완료' ? 'plain' : 'warn'} note={row.failure}>
        {row.result}
      </State>
    ),
  },
  timeColumn((row) => row.at),
]

/** 대상과 내용에 나오는 직원 이름과 사번. 내보낼 때 가린다 */
const peopleOf = (row: Row) => [row.no, row.targetKind === '직원' ? row.target : null, row.review?.task.person ?? null, ...row.facts.map(([name, value]) => (name === '사번' || name === '직원' ? value : null))].filter((name) => name !== null)

const WHOLE_PERIOD = { start: '', end: '' }

/** 누가 언제 어떤 설정을 바꿨는지. 고치거나 지울 수 없다. first는 처음에 고를 분류 */
export function ActionPage({ first }: { first: string }) {
  const loaded = useLoad(loadRows)
  const [rowCount, listRef] = useRowsThatFit()
  const [kind, setKind] = useState(first)
  const [team, setTeam] = useState<PickedTeam | null>(null)
  const [query, setQuery] = useState('')
  const [period, setPeriod] = useState(WHOLE_PERIOD)
  const sorting = useState<Sort | null>({ name: '시각', isDown: true })
  const [open, setOpen] = useState<Row | null>(null)
  const [toast, setMessage] = useToast()
  const { data } = loaded
  const words = query.trim().toLowerCase().split(/\s+/)
  const shown = data?.filter((row) => {
    const day = dayOf(row.at)
    if ((team && !team.names.includes(row.team)) || (kind && row.kind !== kind)) return false
    if (day < period.start || (period.end && day > period.end)) return false
    const text = [row.kind, row.label, row.targetKind, row.target, row.summary, row.by, row.no, row.team, row.failure, ...row.facts.flat()].join(' ').toLowerCase()
    return words.every((word) => text.includes(word))
  })
  const kinds = KINDS.map(([name]) => name).filter((name) => name !== '기타' || data?.some((row) => row.kind === name))
  return (
    <section className="card">
      <h2 className="hidden-text">작업 기록</h2>
      <RecordFilters
        name="작업 기록"
        hint="작업, 대상, 작업자"
        query={query}
        onQuery={setQuery}
        period={period}
        onPeriod={setPeriod}
        action={
          <ExportButton
            page="작업 기록"
            facts={filterFacts(period, team, ['분류', kind], ['검색', query.trim()])}
            total={shown?.length ?? 0}
            hasPeople
            make={(limit) => {
              const rows = sortRows(shown!, COLUMNS, sorting[0]).slice(0, limit)
              return { parts: [tableOf('작업 기록', COLUMNS, rows)], people: rows.flatMap(peopleOf) }
            }}
          />
        }
      >
        <TeamButton picked={team} onPick={setTeam} />
        {can('action.view') && <Choice name="분류" value={kind} options={kinds} onPick={setKind} />}
      </RecordFilters>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {shown && (
        <div ref={listRef} className="action-list by-action">
          {shown.length > 0 ? (
            <SortTable search={[kind, team?.name, query, period.start, period.end].join('|')} rows={shown} columns={COLUMNS} sorting={sorting} pageSize={rowCount} keyOf={(row) => row.key} onPick={setOpen} />
          ) : (
            <p className="muted home-empty">기록 없음</p>
          )}
        </div>
      )}
      {open && (
        <Detail
          row={open}
          onClose={() => setOpen(null)}
          onReopen={() => {
            setOpen(null)
            setMessage('처리할 일로 다시 열림')
            loaded.retry()
          }}
        />
      )}
      {toast}
    </section>
  )
}

/** 감사할 때 확인할 수 있게 서버에 남은 주소와 보낸 내용도 그대로 보여준다 */
function Detail({ row, onClose, onReopen }: { row: Row; onClose: () => void; onReopen: () => void }) {
  const { action, review } = row
  const { isSending, error, send } = useSend()
  const facts: [string, string][] = [
    ['결과', row.failure ? `실패 · ${row.failure}` : row.result],
    ['작업자', [row.by, row.no].filter(Boolean).join(' ')],
    ['부서', row.team],
    ['시각', exactTime(row.at)],
    ...row.facts,
  ]
  // 이름을 모르면 대상에 종류가 이미 적혀 있다
  const target = [!row.target?.startsWith(row.targetKind) && row.targetKind, row.target].filter(Boolean).join(' ') || '대상 기록 없음'
  return (
    <Frame title={row.label} label={<KindTag kind={row.kind} />} note={review ? `${review.task.title} · ${whereLabel(review.task)}` : target} onClose={onClose}>
      <dl className="connect-facts action-facts">
        {facts.map(([name, value], n) => (
          <Fragment key={n}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </Fragment>
        ))}
      </dl>
      {review?.task.type === 'info' && <Hits hits={review.task.hits} />}
      {review?.result === '계정 중지' && (
        <p>
          {isAdmin() ? <a href={pageLink('조직/사용자관리')}>사용자관리</a> : '전체 관리자가 사용자관리'}에서 중지 해제 가능.
        </p>
      )}
      {action && (
        <>
          <h3>원본 기록</h3>
          <pre className="action-raw" tabIndex={0}>
            {`${action.action}\n${action.method} ${action.path}\n응답 번호 ${action.status_code ?? '없음'}`}
            {action.details !== null && `\n${JSON.stringify(action.details, null, 2)}`}
          </pre>
        </>
      )}
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {review?.can_reopen && can('security.edit') && (
        <div className="security-actions">
          <button
            type="button"
            disabled={isSending}
            onClick={() =>
              void send(async () => {
                await consoleApi.reopenSecurityReview(review.id)
                onReopen()
              })
            }
          >
            다시 열기
          </button>
        </div>
      )}
    </Frame>
  )
}
