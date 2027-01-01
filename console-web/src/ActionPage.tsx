import { Building2, Cpu, FileClock, KeyRound, LogIn, type LucideIcon, Plug, Search, ShieldCheck, Wallet } from 'lucide-react'
import { Fragment, useCallback, useState } from 'react'
import { type AdminAction, consoleApi, type GuardrailRecord, type SecurityReview } from './consoleApi'
import { dayLabel, dayOf, daysSince, exactTime, timeLabel } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can, isAdmin } from './login'
import { pageLink } from './menu'
import { PeriodPicker } from './PeriodPicker'
import { Frame, Hits, useToast, whereLabel } from './SecurityDialog'
import { type Column, SortTable } from './SortTable'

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
  ['기타', FileClock],
]
const ICONS = Object.fromEntries(KINDS)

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

/** 서버는 바꾼 내용을 한 줄로 남긴다. 예: 주소 추가, 이메일 추가 / 주소 변경: 분류, 찾을 값 / 새로 만듦 */
function guardRow({ id, guardrail_id, guardrail, summary, reason, name, employee_no, created_at }: GuardrailRecord): Row {
  const row = { ...DONE, key: `guard-${id}`, by: name, no: employee_no, at: created_at }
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
const isTwice = ({ path, failure, status_code }: AdminAction) => status_code !== null && !failure && /^\/(security\/reviews|guardrails)(\/|$)/.test(path) && path !== '/guardrails/suggest'

/** 같은 일이 두 곳에 남으면 자세한 쪽만 보이고, 원본은 그 상세 창에 붙인다. 짝이 없는 기록은 그대로 둔다 */
function joinTwice(actions: AdminAction[], details: Row[]): Row[] {
  const twice = actions.filter(isTwice)
  const joined = new Set<AdminAction>()
  const rows = details.map((row) => {
    const at = Date.parse(row.at)
    // 요청을 먼저 적고 나서 처리한다. 최근 것부터라 처음 찾은 것이 바로 앞의 요청이다
    const action = twice.find((a) => a.employee_no === row.no && a.path.startsWith(row.review ? '/security/' : '/guardrails') && Date.parse(a.created_at) <= at && at - Date.parse(a.created_at) < 10_000)
    if (action) joined.add(action)
    return { ...row, action }
  })
  return [...actions.filter((a) => !joined.has(a)).map(actionRow), ...rows].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
}

/** 보안 관리자는 보안 처리와 가드레일 변경만 본다 */
async function loadRows(): Promise<Row[]> {
  const [actions, reviews, changes] = await Promise.all([can('action.view') ? consoleApi.adminActions() : [], consoleApi.securityReviews(), consoleApi.guardrailChanges()])
  return joinTwice(actions, [...reviews.map(reviewRow), ...changes.map(guardRow)])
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
/** 칸 너비가 늘 같도록 오래된 날짜는 짧게 적는다. 예: 오늘 14:37, 2026.12.30 22:38 */
const shortTime = (at: string) => (daysSince(at) < 2 ? timeLabel(at) : exactTime(at).slice(0, 16).replaceAll('-', '.'))
const Nothing = () => <span className="muted">-</span>

const COLUMNS: Column<Row>[] = [
  { name: '분류', value: (row) => row.kind, show: (row) => <KindTag kind={row.kind} /> },
  { name: '작업자', value: (row) => row.by, show: (row) => row.by },
  { name: '작업', value: (row) => row.label, show: (row) => <b>{row.label}</b> },
  { name: '대상', value: (row) => row.target, show: (row) => (row.target ? <span className="two-lines">{row.target}</span> : <Nothing />) },
  { name: '내용', value: (row) => row.summary || null, show: (row) => (row.summary ? <span className="two-lines">{row.summary}</span> : <Nothing />) },
  {
    name: '결과',
    value: (row) => row.result,
    show: (row) => (
      <>
        <span className={row.failure ? 'over' : undefined}>{row.result}</span>
        {row.failure && <span className="small muted policy-note">{row.failure}</span>}
      </>
    ),
  },
  { name: '시각', value: (row) => Date.parse(row.at), show: (row) => shortTime(row.at) },
]

/** 한 줄의 높이와 표의 머리·쪽 번호 자리. style.css의 .action-list와 같아야 한다 */
const ROW = 52
const REST = 104

/** 스크롤 없이 들어가는 줄 수. 휴대폰에서는 한 줄이 길어 10건씩 본다 */
function useRowsThatFit() {
  const [count, setCount] = useState(10)
  const ref = useCallback((list: HTMLDivElement) => {
    const measure = () => setCount(matchMedia('(max-width: 760px)').matches ? 10 : Math.max(1, Math.floor((list.clientHeight - REST) / ROW)))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    return () => observer.disconnect()
  }, [])
  return [count, ref] as const
}

const WHOLE_PERIOD = { start: '', end: '' }

/** 누가 언제 어떤 설정을 바꿨는지. 고치거나 지울 수 없다. first는 처음에 고를 분류 */
export function ActionPage({ first }: { first: string }) {
  const loaded = useLoad(loadRows)
  const [rowCount, listRef] = useRowsThatFit()
  const [kind, setKind] = useState(first)
  const [query, setQuery] = useState('')
  const [period, setPeriod] = useState(WHOLE_PERIOD)
  const [open, setOpen] = useState<Row | null>(null)
  const [toast, setMessage] = useToast()
  const { data } = loaded
  const words = query.trim().toLowerCase().split(/\s+/)
  const found = data?.filter((row) => {
    const day = dayOf(row.at)
    if (day < period.start || (period.end && day > period.end)) return false
    const text = [row.kind, row.label, row.targetKind, row.target, row.summary, row.by, row.no, row.failure, ...row.facts.flat()].join(' ').toLowerCase()
    return words.every((word) => text.includes(word))
  })
  const shown = found?.filter((row) => !kind || row.kind === kind)
  const count = (name: string) => found?.filter((row) => !name || row.kind === name).length.toLocaleString('ko-KR')
  return (
    <section className="card">
      <h2 className="hidden-text">작업 기록</h2>
      <div className="action-filters" role="search">
        {can('action.view') && (
          <select aria-label="분류" value={kind} onChange={(event) => setKind(event.target.value)}>
            {['', ...KINDS.map(([name]) => name)]
              .filter((name) => name !== '기타' || data?.some((row) => row.kind === '기타'))
              .map((name) => (
                <option key={name} value={name}>
                  {name || '전체 분류'}
                  {found && ` (${count(name)})`}
                </option>
              ))}
          </select>
        )}
        <div className="action-search">
          <Search size={16} aria-hidden />
          <input type="search" aria-label="작업 기록 검색" placeholder="작업, 대상, 작업자" value={query} onChange={(event) => setQuery(event.target.value)} />
        </div>
        <PeriodPicker value={period} onPick={setPeriod} />
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {shown && (
        <div ref={listRef} className="action-list">
          {shown.length > 0 ? (
            <SortTable key={[kind, query, period.start, period.end].join('|')} rows={shown} columns={COLUMNS} first="시각" pageSize={rowCount} keyOf={(row) => row.key} onPick={setOpen} />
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
