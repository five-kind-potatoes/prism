import { useEffect, useRef, useState } from 'react'
import { type ApprovalRow, ApprovalTable } from './ApprovalTable'
import { currentStep } from './approvalPath'
import { BudgetApprovalCard, MyBudgetCard } from './BudgetCards'
import { type BudgetRequest, consoleApi, type EmployeeUsage, type MyBudgetRequest, type MySecurityException, type ReceivedException } from './consoleApi'
import { dollars, daysSince, today } from './format'
import { type Loading, useLoad, Waiting } from './load'
import { can, ifCan } from './login'
import { ExceptionDialog, isExceptionOpen, MyExceptionCard, stateOf } from './MyExceptionCard'
import { pageLink } from './menu'
import { BudgetDialog } from './MyPage'
import { ReceivedCard } from './ReceivedCard'
import { itemNames, periodLabel } from './SecurityExceptionPage'

export const APPROVAL_PAGE = '내 페이지/전자결재'

/** 결재자로서 받은 것. exceptions에는 처리한 것도 있고, budgets에는 기다리는 것만 있다 */
export type Inbox = { exceptions: ReceivedException[]; budgets: BudgetRequest[]; people: Map<number, EmployeeUsage> }
export async function loadInbox(): Promise<Inbox> {
  const [exceptions, pending] = await Promise.all([consoleApi.receivedExceptions(), ifCan('budget.edit', () => consoleApi.budgetRequests('pending'), [])])
  const budgets = pending.filter((r) => can('budget.edit', r.team_id))
  const employees = budgets.length > 0 ? await consoleApi.employeeLimits() : []
  return { exceptions, budgets, people: new Map(employees.map((e) => [e.id, e])) }
}
export const waitingCount = (inbox: Inbox | null) => (inbox ? inbox.exceptions.filter((r) => r.is_my_turn).length + inbox.budgets.length : 0)

type Tab = 'waiting' | 'mine' | 'done'
const TABS: [Tab, string][] = [
  ['waiting', '결재대기'],
  ['mine', '내 신청'],
  ['done', '처리한 결재'],
]
const loadMine = async () => {
  const [exception, budgets, usage] = await Promise.all([consoleApi.mySecurityExceptions(), consoleApi.myBudgetRequests(200), consoleApi.myUsage()])
  return { exception, budgets, usage }
}
type Mine = Awaited<ReturnType<typeof loadMine>>

/** 신청하는 일과 결재하는 일을 모두 하는 화면. 모든 직원이 쓴다. 받은 결재는 메뉴의 건수와 함께 쓰려고 main.tsx에서 읽는다 */
export function ApprovalPage({ myName, inbox, first }: { myName: string; inbox: Loading<Inbox>; /** 주소에 적힌 결재대기 한 건. 바로 연다 */ first?: string }) {
  const [openFirst, setOpenFirst] = useState(first)
  const [picked, setPicked] = useState<Tab | null>(first ? 'waiting' : null)
  const [asking, setAsking] = useState<'kind' | 'exception' | 'budget' | null>(null)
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
      {tab === 'done' && <DoneList myName={myName} inbox={inbox} />}
      {asking === 'kind' && mine.data && <KindDialog mine={mine.data} onPick={setAsking} />}
      {asking === 'exception' && mine.data && <ExceptionDialog data={mine.data.exception} onClose={closeForm} />}
      {asking === 'budget' && mine.data?.usage && <BudgetDialog usage={mine.data.usage} onClose={closeForm} />}
    </>
  )
}

const newestFirst = (a: ApprovalRow, b: ApprovalRow) => Date.parse(b.at) - Date.parse(a.at)
const RESULT = { pending: '승인 대기', approved: '승인', rejected: '반려', canceled: '취소' } as const
const exceptionRow = (r: MySecurityException) => ({ key: `e${r.id}`, kind: 'exception' as const, title: r.title, about: itemNames(r), reason: r.reason, at: r.created_at })
const budgetRow = (r: MyBudgetRequest) => ({ key: `b${r.id}`, kind: 'budget' as const, title: r.title, about: dollars(r.approved_usd ?? r.amount_usd), reason: r.reason, at: r.created_at })

export function waitingException(r: ReceivedException, onDone: () => void): ApprovalRow {
  const canApprove = r.is_requestable && !r.is_expired
  const next = r.steps.slice(r.steps.findIndex(({ status }) => status === 'pending') + 1).find(({ status }) => status === 'waiting')
  return {
    ...exceptionRow(r),
    name: r.name,
    team: r.team,
    myKind: r.my_kind,
    ...waitState(r.created_at, canApprove),
    detail: <ReceivedCard request={r} onDone={onDone} />,
    bulk: canApprove
      ? {
          note: r.is_final ? `허용 ${periodLabel(r.start_on < today() ? today() : r.start_on, r.end_on)}` : `다음 결재자 ${next?.kind} ${next?.name}`,
          approve: () => consoleApi.approveReceivedException(r.id, null), // 신청한 기간 그대로
        }
      : undefined,
  }
}

function waitingBudget(r: BudgetRequest, person: EmployeeUsage | undefined, onDone: () => void): ApprovalRow {
  const limit = Number(person?.limit_usd ?? 0) + Number(r.amount_usd) // 승인한 뒤의 월 한도
  return {
    ...budgetRow(r),
    name: r.name,
    team: r.team,
    myKind: '결재',
    ...waitState(r.created_at, !!person),
    detail: <BudgetApprovalCard request={r} person={person} onDone={onDone} />,
    bulk: person && {
      note: `월 한도 ${person.limit_usd === null ? '없음' : dollars(person.limit_usd)} → ${dollars(limit)} · 이번 달 사용 ${dollars(person.used_usd)}`,
      // 한도가 없던 직원은 쓰던 것이 막힌다. 한도가 있던 직원은 이미 막혀 있던 것이라 알리지 않는다
      warning: person.limit_usd === null && limit <= Number(person.used_usd) ? '승인 즉시 사용 중단' : undefined,
      approve: () => consoleApi.approveBudgetRequest(r, r.amount_usd, person.limit_usd),
    },
  }
}

function waitState(since: string, canApprove: boolean): Pick<ApprovalRow, 'state' | 'stateStyle'> {
  if (!canApprove) return { state: '반려만 가능', stateStyle: 'warn' }
  const days = daysSince(since)
  return { state: days > 0 ? `${days}일째 대기` : '대기', stateStyle: 'canceled' }
}

/** 내가 결재할 차례인 신청. 오래 기다린 것부터 */
export function waitingRows({ exceptions, budgets, people }: Inbox, onDone = () => {}): ApprovalRow[] {
  const rows = [...exceptions.filter((r) => r.is_my_turn).map((r) => waitingException(r, onDone)), ...budgets.map((r) => waitingBudget(r, people.get(r.account_id), onDone))]
  return rows.sort((a, b) => newestFirst(b, a))
}

function WaitingList({ inbox, first, onDone }: { inbox: Loading<Inbox>; first?: string; onDone: () => void }) {
  const { data, error } = inbox
  if (!data) return <Waiting {...inbox} />
  return (
    <>
      {error && <Waiting {...inbox} />}
      <ApprovalTable rows={waitingRows(data, onDone)} first={first} onBulkDone={onDone} />
    </>
  )
}

const STATE_STYLE = { pending: 'canceled', scheduled: 'approved', active: 'approved', ended: 'canceled', rejected: 'rejected', canceled: 'canceled' } as const
const STATUS_STYLE = { pending: 'canceled', approved: 'approved', rejected: 'rejected', canceled: 'canceled' } as const

function MyList({ mine, myName }: { mine: Loading<Mine>; myName: string }) {
  const { data, error, retry } = mine
  if (!data) return <Waiting {...mine} />
  const me = { name: myName, team: null }
  const exceptions = data.exception.requests.filter((r) => r.state !== 'canceled')
  const budgets = data.budgets.filter((r) => r.status !== 'canceled')
  const rows: (ApprovalRow & { isOpen: boolean })[] = [
    ...exceptions.map((r) => ({
      ...exceptionRow(r),
      ...me,
      isOpen: isExceptionOpen(r),
      reviewer: currentStep(r.steps),
      state: stateOf(r),
      stateStyle: STATE_STYLE[r.state],
      detail: <MyExceptionCard request={r} myName={myName} onChange={retry} />,
    })),
    ...budgets.map((r) => ({
      ...budgetRow(r),
      ...me,
      isOpen: r.status === 'pending',
      // 예산은 결재자를 정하지 않고, 처리한 사람의 이름만 남는다
      reviewer: { name: r.decided_by ?? '예산 담당자' },
      state: r.status === 'pending' ? '결재 대기' : RESULT[r.status],
      stateStyle: STATUS_STYLE[r.status],
      detail: <MyBudgetCard request={r} limit={data.usage?.limit_usd ?? null} onChange={retry} />,
    })),
  ]
  return (
    <>
      {error && <Waiting {...mine} />}
      {/* 진행 중인 것부터, 그 안에서는 최근 것부터 */}
      <ApprovalTable rows={rows.sort((a, b) => Number(b.isOpen) - Number(a.isOpen) || newestFirst(a, b))} hasName={false} hasMyKind={false} hasReviewer />
    </>
  )
}

/** 예산 신청은 처리한 사람의 이름만 남아서, 이름으로 내가 처리한 것을 고른다 */
const loadMyBudgetDecisions = async (myName: string) => {
  const lists = await Promise.all((['approved', 'rejected'] as const).map((status) => ifCan('budget.edit', () => consoleApi.budgetRequests(status), [])))
  return lists.flat().filter((r) => r.decided_by === myName)
}

function DoneList({ myName, inbox }: { myName: string; inbox: Loading<Inbox> }) {
  const budgets = useLoad(() => loadMyBudgetDecisions(myName))
  if (!inbox.data) return <Waiting {...inbox} />
  if (!budgets.data) return <Waiting {...budgets} />
  const rows: ApprovalRow[] = [
    ...inbox.data.exceptions
      .filter((r) => r.my_at !== null)
      .map((r) => ({
        ...exceptionRow(r),
        at: r.my_at!,
        name: r.name,
        team: r.team,
        myKind: r.my_kind,
        state: r.state === 'pending' ? '진행 중' : RESULT[r.status],
        stateStyle: STATUS_STYLE[r.status],
        detail: <ReceivedCard request={r} />,
      })),
    ...budgets.data.map((r) => ({
      ...budgetRow(r),
      at: r.closed_at!,
      name: r.name,
      team: r.team,
      myKind: '결재',
      state: RESULT[r.status],
      stateStyle: STATUS_STYLE[r.status],
      detail: <BudgetApprovalCard request={r} />,
    })),
  ]
  return <ApprovalTable rows={rows.sort(newestFirst)} dateName="처리일" />
}

/** 무엇을 신청할지 고르는 창. 지금 신청할 수 없는 것은 까닭을 보여 준다 */
function KindDialog({ mine: { exception, budgets, usage }, onPick }: { mine: Mine; onPick: (kind: 'exception' | 'budget' | null) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const noBudget = !usage ? '소속 팀 없음' : budgets.some(({ status }) => status === 'pending') ? '승인 대기 중' : ''
  const kinds = [
    { kind: 'exception', name: '보안 예외 신청', problem: exception.items.length === 0 ? '검사 대상 없음' : '' },
    { kind: 'budget', name: '예산 신청', problem: noBudget },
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
