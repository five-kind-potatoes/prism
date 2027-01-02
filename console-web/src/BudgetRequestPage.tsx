import { useState } from 'react'
import { type Inbox } from './ApprovalPage'
import { ApprovalTable } from './ApprovalTable'
import { reviewerOf } from './approvalPath'
import { budgetAmount, BudgetReviewCard, budgetState, stopsNow } from './BudgetCards'
import { toOrg } from './budgetMath'
import { type BudgetRequest, consoleApi } from './consoleApi'
import { dollars } from './format'
import { type Loading, useLoad, Waiting } from './load'
import { can } from './login'

export const BUDGET_REQUEST_PAGE = '예산/예산 신청'

type Tab = 'review' | BudgetRequest['status']
const TABS: [Tab, string][] = [
  ['review', '승인 대기'],
  ['pending', '결재 중'],
  ['approved', '승인'],
  ['rejected', '반려'],
  ['canceled', '취소'],
]
const STYLE = { pending: 'canceled', review: 'canceled', approved: 'approved', rejected: 'rejected', canceled: 'canceled' } as const

const load = async (status: BudgetRequest['status']) => {
  const [requests, teams, usage, services, employees] = await Promise.all([
    consoleApi.budgetRequests(status),
    consoleApi.teams(),
    consoleApi.usage(),
    consoleApi.services(),
    consoleApi.employeeLimits(),
  ])
  const orgs = new Map(teams.flatMap((team) => usage.filter((u) => u.team_id === team.id).map((u) => [team.id, toOrg(team, u, services, employees)] as const)))
  return { requests, orgs, people: new Map(employees.map((e) => [e.id, e])) }
}

/** 직원이 자기 한도를 올려 달라고 낸 신청. 맡은 조직의 것만 서버가 보낸다. 결재는 신청한 직원이 정한 사람이 전자결재에서 하고, 결재가 끝나면 예산 담당자가 여기서 승인해야 한도가 오른다 */
export function BudgetRequestPage({ inbox }: { inbox: Loading<Inbox> }) {
  const [tab, setTab] = useState<Tab>('review')
  const status = tab === 'review' ? 'pending' : tab // 결재 중인 것과 승인 대기를 서버는 함께 준다
  const loaded = useLoad(() => load(status), status)
  const { data } = loaded
  const waiting = inbox.data?.budgetReviews.length ?? 0
  function refresh() {
    loaded.retry()
    inbox.retry() // 메뉴의 건수
  }
  const requests = data?.requests.filter((r) => status !== 'pending' || r.state === tab)
  // 서버는 최근 것부터 준다. 기다리는 것은 오래된 것부터 보인다
  if (status === 'pending') requests?.reverse()
  return (
    <>
      <div className="filters">
        <div className="tabs" role="group" aria-label="상태">
          {TABS.map(([value, label]) => (
            <button key={value} aria-pressed={value === tab} onClick={() => setTab(value)}>
              {label} {value === 'review' && waiting > 0 && <span className="count">{waiting}</span>}
            </button>
          ))}
        </div>
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && requests && (
        <ApprovalTable
          key={tab}
          hasMyKind={false}
          hasReviewer
          exportAs={{ page: '예산 신청', state: TABS.find(([value]) => value === tab)![1] }}
          onBulkDone={tab === 'review' && can('budget.edit') ? refresh : undefined}
          rows={requests.map((r) => {
            const person = data.people.get(r.account_id)
            const canDecide = r.state === 'review' && can('budget.edit', r.team_id)
            const isBlocked = r.state === 'review' && !person
            return {
              key: String(r.id),
              kind: 'budget',
              title: r.title,
              about: budgetAmount(r),
              reason: r.reason,
              name: r.name,
              team: r.team,
              at: r.created_at,
              reviewer: reviewerOf(r, '예산 담당자'),
              state: (isBlocked ? '반려만 가능' : budgetState(r)) + (r.is_solo ? ' · 1인 결재' : ''),
              stateStyle: isBlocked ? 'warn' : STYLE[r.state],
              detail: <BudgetReviewCard request={r} person={person} org={data.orgs.get(r.team_id)} onDone={canDecide ? refresh : undefined} />,
              bulk:
                canDecide && person
                  ? {
                      note: `월 한도 ${person.limit_usd === null ? '없음' : dollars(person.limit_usd)} → ${dollars(Number(person.limit_usd) + Number(r.amount_usd))} · 이번 달 사용 ${dollars(person.used_usd)}`,
                      warning: stopsNow(person.limit_usd, person.used_usd, r.amount_usd) ? '승인 즉시 사용 중단' : undefined,
                      approve: () => consoleApi.approveBudgetRequest(r, r.amount_usd, person.limit_usd), // 신청한 금액 그대로
                    }
                  : undefined,
            }
          })}
        />
      )}
    </>
  )
}
