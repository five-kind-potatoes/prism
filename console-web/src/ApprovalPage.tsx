import { useEffect, useState } from 'react'
import { type ApprovalRow, ApprovalTable } from './ApprovalTable'
import { reviewerOf } from './approvalPath'
import { consoleApi, type MySecurityException, type ReceivedException, type SecurityException } from './consoleApi'
import { daysSince } from './format'
import { type Loading, useLoad, Waiting } from './load'
import { ifCan } from './login'
import { ExceptionDialog, isExceptionOpen, MyExceptionCard, stateOf } from './MyExceptionCard'
import { pageLink } from './menu'
import { nextOf, ReceivedCard } from './ReceivedCard'
import { itemNames } from './SecurityExceptionPage'

export const APPROVAL_PAGE = '내 페이지/전자결재'

/** 결재자로서 받은 것. exceptions에는 처리한 것도 있다. reviews는 결재가 끝나 보안 관리자의 승인을 기다리는 것 */
export type Inbox = { exceptions: ReceivedException[]; reviews: SecurityException[] }
export async function loadInbox(): Promise<Inbox> {
  const [exceptions, unfinished] = await Promise.all([
    consoleApi.receivedExceptions(),
    ifCan('security.edit', () => consoleApi.securityExceptions('pending'), []),
  ])
  return { exceptions, reviews: unfinished.filter((r) => r.state === 'review') }
}
export const waitingCount = (inbox: Inbox | null) => inbox?.exceptions.filter((r) => r.is_my_turn).length ?? 0

type Tab = 'waiting' | 'mine' | 'done'
const TABS: [Tab, string][] = [
  ['waiting', '결재대기'],
  ['mine', '내 신청'],
  ['done', '처리한 결재'],
]
type Mine = Awaited<ReturnType<typeof consoleApi.mySecurityExceptions>>

/** 신청하는 일과 결재하는 일을 모두 하는 화면. 모든 직원이 쓴다. 받은 결재는 메뉴의 건수와 함께 쓰려고 main.tsx에서 읽는다 */
export function ApprovalPage({ myName, inbox, first }: { myName: string; inbox: Loading<Inbox>; /** 주소에 적힌 결재대기 한 건. 바로 연다 */ first?: string }) {
  const [openFirst, setOpenFirst] = useState(first)
  const [picked, setPicked] = useState<Tab | null>(first ? 'waiting' : null)
  const [isAsking, setIsAsking] = useState(false)
  const mine = useLoad(consoleApi.mySecurityExceptions)
  const waiting = waitingCount(inbox.data)
  useEffect(() => {
    // 창을 닫은 뒤 새로고침하거나 탭을 다시 눌렀을 때 또 열리지 않게 주소를 되돌린다
    if (first) location.replace(pageLink(APPROVAL_PAGE))
  }, [first])
  // 고르기 전에는, 기다리는 결재가 있으면 그것부터 보인다
  const tab = picked ?? (waiting > 0 ? 'waiting' : 'mine')
  function closeForm() {
    setIsAsking(false)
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
        <button className="primary" disabled={!mine.data?.items.length} title={mine.data?.items.length === 0 ? '검사 대상 없음' : undefined} onClick={() => setIsAsking(true)}>
          보안 예외 신청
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
      {isAsking && mine.data && <ExceptionDialog data={mine.data} onClose={closeForm} />}
    </>
  )
}

const newestFirst = (a: ApprovalRow, b: ApprovalRow) => Date.parse(b.at) - Date.parse(a.at)
const RESULT = { approved: '승인', rejected: '반려', canceled: '취소' } as const
const exceptionRow = (r: MySecurityException) => ({ key: `e${r.id}`, title: r.title, about: itemNames(r), reason: r.reason, at: r.created_at })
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
          note: `다음 차례 ${nextOf(r)}`,
          approve: () => consoleApi.approveReceivedException(r.id),
        }
      : undefined,
  }
}

function waitState(since: string, canApprove: boolean): Pick<ApprovalRow, 'state' | 'stateStyle'> {
  if (!canApprove) return { state: '반려만 가능', stateStyle: 'warn' }
  const days = daysSince(since)
  return { state: days > 0 ? `${days}일째 대기` : '대기', stateStyle: 'canceled' }
}

/** 내가 결재할 차례인 신청. 오래 기다린 것부터 */
export function waitingRows({ exceptions }: Inbox, onDone = () => {}): ApprovalRow[] {
  return exceptions
    .filter((r) => r.is_my_turn)
    .map((r) => waitingException(r, onDone))
    .sort((a, b) => newestFirst(b, a))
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

const STATE_STYLE = { pending: 'canceled', review: 'canceled', scheduled: 'approved', active: 'approved', ended: 'canceled', rejected: 'rejected', canceled: 'canceled' } as const
const STATUS_STYLE = { pending: 'canceled', approved: 'approved', rejected: 'rejected', canceled: 'canceled' } as const

function MyList({ mine, myName }: { mine: Loading<Mine>; myName: string }) {
  const { data, error, retry } = mine
  if (!data) return <Waiting {...mine} />
  const rows = data.requests
    .filter((r) => r.state !== 'canceled')
    .map((r) => ({
      ...exceptionRow(r),
      name: myName,
      team: null,
      isOpen: isExceptionOpen(r),
      reviewer: reviewerOf(r),
      state: stateOf(r),
      stateStyle: STATE_STYLE[r.state],
      detail: <MyExceptionCard request={r} myName={myName} onChange={retry} />,
    }))
  return (
    <>
      {error && <Waiting {...mine} />}
      {/* 진행 중인 것부터, 그 안에서는 최근 것부터 */}
      <ApprovalTable rows={rows.sort((a, b) => Number(b.isOpen) - Number(a.isOpen) || newestFirst(a, b))} hasName={false} hasMyKind={false} hasReviewer />
    </>
  )
}

function DoneList({ inbox }: { inbox: Loading<Inbox> }) {
  if (!inbox.data) return <Waiting {...inbox} />
  const rows = inbox.data.exceptions
    .filter((r) => r.my_at !== null)
    .map((r) => ({
      ...exceptionRow(r),
      at: r.my_at!,
      name: r.name,
      team: r.team,
      myKind: r.my_kind,
      state: r.status === 'pending' ? stateOf(r) : RESULT[r.status],
      stateStyle: STATUS_STYLE[r.status],
      detail: <ReceivedCard request={r} />,
    }))
  return <ApprovalTable rows={rows.sort(newestFirst)} dateName="처리일" />
}
