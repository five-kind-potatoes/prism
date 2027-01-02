import { useEffect, useRef, useState } from 'react'
import { type ApprovalRow, ApprovalTable, type Kind } from './ApprovalTable'
import { nextOf, reviewerOf } from './approvalPath'
import { budgetAmount, BudgetDialog, budgetState, MyBudgetCard, ReceivedBudgetCard } from './BudgetCards'
import { type BudgetRequest, consoleApi, type MyBudgetRequest, type MySecurityException, type ReceivedBudget, type ReceivedException, type SecurityException } from './consoleApi'
import { daysSince } from './format'
import { type Loading, useLoad, Waiting } from './load'
import { can, ifCan } from './login'
import { ExceptionDialog, isExceptionOpen, MyExceptionCard, stateOf } from './MyExceptionCard'
import { pageLink } from './menu'
import { ReceivedCard } from './ReceivedCard'
import { itemNames } from './SecurityExceptionPage'

export const APPROVAL_PAGE = '내 페이지/전자결재'

/** exceptions와 budgets는 결재자로서 받은 것이고 처리한 것도 있다. reviews와 budgetReviews는 결재가 끝나 보안 관리자나 예산 담당자로서 승인할 것 */
export type Inbox = { exceptions: ReceivedException[]; budgets: ReceivedBudget[]; reviews: SecurityException[]; budgetReviews: BudgetRequest[] }
export async function loadInbox(): Promise<Inbox> {
  const [exceptions, budgets, unfinished, unfinishedBudgets] = await Promise.all([
    consoleApi.receivedExceptions(),
    consoleApi.receivedBudgets(),
    ifCan('security.edit', () => consoleApi.securityExceptions('pending'), []),
    ifCan('budget.edit', () => consoleApi.budgetRequests('pending'), []),
  ])
  return {
    exceptions,
    budgets,
    reviews: unfinished.filter((r) => r.state === 'review'),
    budgetReviews: unfinishedBudgets.filter((r) => r.state === 'review' && can('budget.edit', r.team_id)),
  }
}
export const waitingCount = (inbox: Inbox | null) => (inbox ? [...inbox.exceptions, ...inbox.budgets].filter((r) => r.is_my_turn).length : 0)

type Tab = 'waiting' | 'mine' | 'done'
const TABS: [Tab, string][] = [
  ['waiting', '결재대기'],
  ['mine', '내 신청'],
  ['done', '처리한 결재'],
]
const loadMine = async () => {
  const [exception, budgets, usage, rules] = await Promise.all([consoleApi.mySecurityExceptions(), consoleApi.myBudgetRequests(200), consoleApi.myUsage(), consoleApi.approvalRules()])
  return { exception, budgets, usage, rules }
}
type Mine = Awaited<ReturnType<typeof loadMine>>

/** 지금 신청할 수 없는 까닭. 신청할 수 있으면 빈 글자 */
const exceptionProblem = ({ exception }: Mine) => (exception.items.length === 0 ? '검사 대상 없음' : '')
const budgetProblem = ({ budgets, usage }: Mine) => (!usage ? '소속 팀 없음' : budgets.some(({ status }) => status === 'pending') ? '진행 중인 신청 있음' : '')

/** 주소에 적으면 예산 신청 창을 연다 */
export const ASK_BUDGET = 'budget'

/** 신청하는 일과 결재하는 일을 모두 하는 화면. 모든 직원이 쓴다. 받은 결재는 메뉴의 건수와 함께 쓰려고 main.tsx에서 읽는다 */
export function ApprovalPage({ myName, inbox, first }: { myName: string; inbox: Loading<Inbox>; /** 주소에 적힌 결재대기 한 건이나 ASK_BUDGET. 바로 연다 */ first?: string }) {
  const [openFirst, setOpenFirst] = useState(first)
  const [picked, setPicked] = useState<Tab | null>(!first ? null : first === ASK_BUDGET ? 'mine' : 'waiting')
  const [asking, setAsking] = useState<'kind' | Kind | null>(first === ASK_BUDGET ? 'budget' : null)
  const mine = useLoad(loadMine)
  const waiting = waitingCount(inbox.data)
  useEffect(() => {
    // 창을 닫은 뒤 새로고침하거나 탭을 다시 눌렀을 때 또 열리지 않게 주소를 되돌린다
    if (first) location.replace(pageLink(APPROVAL_PAGE))
  }, [first])
  // 고르기 전에는, 기다리는 결재가 있으면 그것부터 보인다
  const tab = picked ?? (waiting > 0 ? 'waiting' : 'mine')
  function closeForm() {
    setAsking(null)
    setPicked('mine')
    mine.retry()
    inbox.retry() // 자기가 결재할 신청일 수 있다
  }
  return (
    <>
      <div className="filters">
        <div className="tabs" role="group" aria-label="화면 고르기">
          {TABS.map(([value, label]) => (
            <button
              key={value}
              aria-pressed={value === tab}
              onClick={() => {
                setPicked(value)
                setOpenFirst(undefined)
              }}
            >
              {label} {value === 'waiting' && waiting > 0 && <span className="count">{waiting}</span>}
            </button>
          ))}
        </div>
        <button className="primary" disabled={!mine.data} onClick={() => setAsking('kind')}>
          결재 신청
        </button>
      </div>
      {tab === 'waiting' && (
        <WaitingList
          inbox={inbox}
          first={openFirst}
          onDone={() => {
            setPicked('waiting') // 마지막 한 건을 처리해도 다른 탭으로 넘어가지 않게 한다
            inbox.retry()
          }}
        />
      )}
      {tab === 'mine' && <MyList mine={mine} myName={myName} />}
      {tab === 'done' && <DoneList inbox={inbox} />}
      {asking === 'kind' && mine.data && <KindDialog mine={mine.data} onPick={setAsking} />}
      {asking === 'exception' && mine.data && <ExceptionDialog data={mine.data.exception} hasPath={mine.data.rules.exception} onClose={closeForm} />}
      {asking === 'budget' && mine.data?.usage && budgetProblem(mine.data) === '' && (
        <BudgetDialog usage={mine.data.usage} me={mine.data.exception.me} suggested={mine.data.exception.suggested} hasPath={mine.data.rules.budget} onClose={closeForm} />
      )}
    </>
  )
}

const newestFirst = (a: ApprovalRow, b: ApprovalRow) => Date.parse(b.at) - Date.parse(a.at)
const RESULT = { approved: '승인', rejected: '반려', canceled: '취소' } as const
const exceptionRow = (r: MySecurityException) => ({ key: `e${r.id}`, kind: 'exception' as const, title: r.title, about: itemNames(r), reason: r.reason, at: r.created_at })
const budgetRow = (r: MyBudgetRequest) => ({ key: `b${r.id}`, kind: 'budget' as const, title: r.title, about: budgetAmount(r), reason: r.reason, at: r.created_at })

function waitingException(r: ReceivedException, onDone: () => void): ApprovalRow {
  const canApprove = r.is_requestable && !r.is_expired
  return {
    ...exceptionRow(r),
    name: r.name,
    team: r.team,
    myKind: r.my_kind,
    ...waitState(r.created_at, canApprove),
    detail: <ReceivedCard request={r} onDone={onDone} />,
    bulk: canApprove
      ? {
          note: `다음 차례 ${nextOf(r, '보안 관리자')}`,
          approve: () => consoleApi.approveReceivedException(r.id),
        }
      : undefined,
  }
}

function waitingBudget(r: ReceivedBudget, onDone: () => void): ApprovalRow {
  const canApprove = r.used_usd !== null // 소속 팀의 직원이 아니게 됐으면 비어 있다
  return {
    ...budgetRow(r),
    name: r.name,
    team: r.team,
    myKind: r.my_kind,
    ...waitState(r.created_at, canApprove),
    detail: <ReceivedBudgetCard request={r} onDone={onDone} />,
    bulk: canApprove ? { note: `다음 차례 ${nextOf(r, '예산 담당자')}`, approve: () => consoleApi.approveReceivedBudget(r.id) } : undefined,
  }
}

function waitState(since: string, canApprove: boolean): Pick<ApprovalRow, 'state' | 'stateStyle'> {
  if (!canApprove) return { state: '반려만 가능', stateStyle: 'warn' }
  const days = daysSince(since)
  return { state: days > 0 ? `${days}일째 대기` : '대기', stateStyle: 'canceled' }
}

/** 내가 결재할 차례인 신청. 오래 기다린 것부터 */
export function waitingRows({ exceptions, budgets }: Inbox, onDone = () => {}): ApprovalRow[] {
  const rows = [...exceptions.filter((r) => r.is_my_turn).map((r) => waitingException(r, onDone)), ...budgets.filter((r) => r.is_my_turn).map((r) => waitingBudget(r, onDone))]
  return rows.sort((a, b) => newestFirst(b, a))
}

function WaitingList({ inbox, first, onDone }: { inbox: Loading<Inbox>; first?: string; onDone: () => void }) {
  const { data, error } = inbox
  if (!data) return <Waiting {...inbox} />
  return (
    <>
      {error && <Waiting {...inbox} />}
      <ApprovalTable hasKinds rows={waitingRows(data, onDone)} first={first} onBulkDone={onDone} />
    </>
  )
}

const STATE_STYLE = { pending: 'canceled', review: 'canceled', scheduled: 'approved', active: 'approved', ended: 'canceled', rejected: 'rejected', canceled: 'canceled' } as const
const STATUS_STYLE = { pending: 'canceled', approved: 'approved', rejected: 'rejected', canceled: 'canceled' } as const

function MyList({ mine, myName }: { mine: Loading<Mine>; myName: string }) {
  const { data, error, retry } = mine
  if (!data) return <Waiting {...mine} />
  const me = { name: myName, team: null }
  const exceptions = data.exception.requests.filter((r) => r.state !== 'canceled')
  const budgets = data.budgets.filter((r) => r.state !== 'canceled')
  const rows: (ApprovalRow & { isOpen: boolean })[] = [
    ...exceptions.map((r) => ({
      ...exceptionRow(r),
      ...me,
      isOpen: isExceptionOpen(r),
      reviewer: reviewerOf(r, '보안 관리자'),
      state: stateOf(r),
      stateStyle: STATE_STYLE[r.state],
      detail: <MyExceptionCard request={r} myName={myName} onChange={retry} />,
    })),
    ...budgets.map((r) => ({
      ...budgetRow(r),
      ...me,
      isOpen: r.status === 'pending',
      reviewer: reviewerOf(r, '예산 담당자'),
      state: budgetState(r),
      stateStyle: STATUS_STYLE[r.status],
      detail: <MyBudgetCard request={r} myName={myName} usage={data.usage} onChange={retry} />,
    })),
  ]
  return (
    <>
      {error && <Waiting {...mine} />}
      {/* 진행 중인 것부터, 그 안에서는 최근 것부터 */}
      <ApprovalTable hasKinds rows={rows.sort((a, b) => Number(b.isOpen) - Number(a.isOpen) || newestFirst(a, b))} hasName={false} hasMyKind={false} hasReviewer />
    </>
  )
}

function DoneList({ inbox }: { inbox: Loading<Inbox> }) {
  if (!inbox.data) return <Waiting {...inbox} />
  const mine = (r: ReceivedException | ReceivedBudget) => ({ at: r.my_at!, name: r.name, team: r.team, myKind: r.my_kind, stateStyle: STATUS_STYLE[r.status] })
  const rows: ApprovalRow[] = [
    ...inbox.data.exceptions
      .filter((r) => r.my_at !== null)
      .map((r) => ({ ...exceptionRow(r), ...mine(r), state: r.status === 'pending' ? stateOf(r) : RESULT[r.status], detail: <ReceivedCard request={r} /> })),
    ...inbox.data.budgets.filter((r) => r.my_at !== null).map((r) => ({ ...budgetRow(r), ...mine(r), state: budgetState(r), detail: <ReceivedBudgetCard request={r} /> })),
  ]
  return <ApprovalTable hasKinds rows={rows.sort(newestFirst)} dateName="처리일" />
}

/** 무엇을 신청할지 고르는 창. 지금 신청할 수 없는 것은 까닭을 보여 준다 */
function KindDialog({ mine, onPick }: { mine: Mine; onPick: (kind: Kind | null) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const kinds = [
    { kind: 'exception', name: '보안 예외 신청', problem: exceptionProblem(mine) },
    { kind: 'budget', name: '예산 신청', problem: budgetProblem(mine) },
  ] as const
  return (
    <dialog ref={dialog} onClose={() => onPick(null)} aria-labelledby="kind-title">
      <h2 id="kind-title">결재 신청</h2>
      <div className="kind-choices">
        {kinds.map(({ kind, name, problem }) => (
          <button key={kind} disabled={problem !== ''} onClick={() => onPick(kind)}>
            <b>{name}</b>
            {problem && <span className="small muted">{problem}</span>}
          </button>
        ))}
      </div>
      <div className="actions">
        <button onClick={() => dialog.current?.close()}>취소</button>
      </div>
    </dialog>
  )
}
