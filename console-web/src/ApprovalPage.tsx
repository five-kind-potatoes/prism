import { type ReactNode, useEffect, useRef, useState } from 'react'
import { BudgetApprovalCard, MyBudgetCard } from './BudgetCards'
import { type BudgetRequest, consoleApi, type EmployeeUsage, type ReceivedException } from './consoleApi'
import { type Loading, useLoad, Waiting } from './load'
import { can, ifCan } from './login'
import { ExceptionDialog, isExceptionOpen, MyExceptionCard } from './MyExceptionCard'
import { BudgetDialog } from './MyPage'
import { ReceivedCard } from './ReceivedCard'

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
/** 종류가 다른 신청을 한 목록에 섞을 때 쓴다. at이 늦은 것부터 보인다 */
type Item = { at: string; card: ReactNode }
const newestFirst = (items: Item[]) => items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map(({ card }) => card)

const loadMine = async () => {
  const [exception, budgets, usage] = await Promise.all([consoleApi.mySecurityExceptions(), consoleApi.myBudgetRequests(), consoleApi.myUsage()])
  return { exception, budgets, usage }
}
type Mine = Awaited<ReturnType<typeof loadMine>>

/** 신청하는 일과 결재하는 일을 모두 하는 화면. 모든 직원이 쓴다. 받은 결재는 메뉴의 건수와 함께 쓰려고 main.tsx에서 읽는다 */
export function ApprovalPage({ myName, inbox }: { myName: string; inbox: Loading<Inbox> }) {
  const [picked, setPicked] = useState<Tab | null>(null)
  const [asking, setAsking] = useState<'kind' | 'exception' | 'budget' | null>(null)
  const mine = useLoad(loadMine)
  const waiting = waitingCount(inbox.data)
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
      <div className="filters my-width">
        <div className="tabs" role="group" aria-label="화면 고르기">
          {TABS.map(([value, label]) => (
            <button key={value} aria-pressed={value === tab} onClick={() => setPicked(value)}>
              {label} {value === 'waiting' && waiting > 0 && <span className="count">{waiting}</span>}
            </button>
          ))}
        </div>
        <button className="primary" disabled={!mine.data} onClick={() => setAsking('kind')}>
          결재 신청
        </button>
      </div>
      <div className="my-page">
        <section className="card" aria-label="목록">
          {tab === 'waiting' && (
            <WaitingList
              inbox={inbox}
              onDone={() => {
                setPicked('waiting') // 마지막 한 건을 처리해도 다른 탭으로 넘어가지 않게 한다
                inbox.retry()
              }}
            />
          )}
          {tab === 'mine' && <MyList mine={mine} myName={myName} />}
          {tab === 'done' && <DoneList myName={myName} inbox={inbox} />}
        </section>
      </div>
      {asking === 'kind' && mine.data && <KindDialog mine={mine.data} onPick={setAsking} />}
      {asking === 'exception' && mine.data && <ExceptionDialog data={mine.data.exception} onClose={closeForm} />}
      {asking === 'budget' && mine.data?.usage && <BudgetDialog usage={mine.data.usage} onClose={closeForm} />}
    </>
  )
}

function WaitingList({ inbox, onDone }: { inbox: Loading<Inbox>; onDone: () => void }) {
  const { data, error } = inbox
  if (!data) return <Waiting {...inbox} />
  const items = [
    ...data.exceptions.filter((r) => r.is_my_turn).map((r) => ({ at: r.created_at, card: <ReceivedCard key={`e${r.id}`} request={r} onDone={onDone} /> })),
    ...data.budgets.map((r) => ({ at: r.created_at, card: <BudgetApprovalCard key={`b${r.id}`} request={r} person={data.people.get(r.account_id)} onDone={onDone} /> })),
  ]
  return (
    <>
      {error && <Waiting {...inbox} />}
      {items.length === 0 && <p className="muted">처리할 결재 없음</p>}
      {newestFirst(items)}
    </>
  )
}

function MyList({ mine, myName }: { mine: Loading<Mine>; myName: string }) {
  const { data, error, retry } = mine
  if (!data) return <Waiting {...mine} />
  const items = [
    ...data.exception.requests
      .filter((r) => r.state !== 'canceled')
      .map((r) => ({ isOpen: isExceptionOpen(r), at: r.created_at, card: <MyExceptionCard key={`e${r.id}`} request={r} myName={myName} onChange={retry} /> })),
    ...data.budgets.filter((r) => r.status !== 'canceled').map((r) => ({ isOpen: r.status === 'pending', at: r.created_at, card: <MyBudgetCard key={`b${r.id}`} request={r} onChange={retry} /> })),
  ]
  const open = items.filter(({ isOpen }) => isOpen)
  const ended = items.filter(({ isOpen }) => !isOpen)
  return (
    <>
      {error && <Waiting {...mine} />}
      {open.length === 0 && <p className="muted">진행 중인 신청 없음</p>}
      {newestFirst(open)}
      {ended.length > 0 && (
        <details>
          <summary>끝난 신청 {ended.length}건</summary>
          <div className="received-done">{newestFirst(ended)}</div>
        </details>
      )}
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
  const items = [
    ...inbox.data.exceptions.filter((r) => !r.is_my_turn).map((r) => ({ at: r.created_at, card: <ReceivedCard key={`e${r.id}`} request={r} /> })),
    ...budgets.data.map((r) => ({ at: r.created_at, card: <BudgetApprovalCard key={`b${r.id}`} request={r} /> })),
  ]
  return items.length === 0 ? <p className="muted">처리한 결재 없음</p> : newestFirst(items)
}

/** 무엇을 신청할지 고르는 창. 지금 신청할 수 없는 것은 까닭을 보여 준다 */
function KindDialog({ mine: { exception, budgets, usage }, onPick }: { mine: Mine; onPick: (kind: 'exception' | 'budget' | null) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const noBudget = !usage ? '소속 팀 없음' : usage.limit_usd === null ? '정해진 한도가 없어 신청 불필요' : budgets.some(({ status }) => status === 'pending') ? '처리를 기다리는 예산 신청 있음' : ''
  const kinds = [
    { kind: 'exception', name: '보안 예외', about: '막히거나 가려지는 정보를 정한 기간만 사용', problem: exception.items.length === 0 ? '신청할 수 있는 검사 대상 없음' : '' },
    { kind: 'budget', name: '예산', about: '내 월 한도 올리기', problem: noBudget },
  ] as const
  return (
    <dialog ref={dialog} onClose={() => onPick(null)} aria-labelledby="kind-title">
      <h2 id="kind-title">결재 신청</h2>
      <div className="kind-choices">
        {kinds.map(({ kind, name, about, problem }) => (
          <button key={kind} disabled={problem !== ''} onClick={() => onPick(kind)}>
            <b>{name}</b>
            <span className="small muted">{problem || about}</span>
          </button>
        ))}
      </div>
      <div className="actions">
        <button onClick={() => dialog.current?.close()}>취소</button>
      </div>
    </dialog>
  )
}
