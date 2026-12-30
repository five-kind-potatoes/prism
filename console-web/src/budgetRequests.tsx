import { type BudgetRequest, budgetApi } from './api'
import { DecisionDialog } from './DecisionDialog'
import { dayLabel, monthEnd, today, won } from './format'
import { LimitChange } from './LimitChange'
import { pageLink } from './menu'
import type { RequestView } from './RequestBoard'

const BUDGET_PAGE = pageLink('예산/예산 배분')

const amountOf = (r: BudgetRequest) => r.approved_amount_krw ?? r.requested_amount_krw

/** 팀 한도가 모자라 신청 금액 그대로는 승인할 수 없는지. 한도는 마지막 단계에서만 바뀌므로 그때만 본다. */
function isShort(r: BudgetRequest): boolean {
  const isLastStep = r.steps.filter((step) => step.status === 'pending').length === 1
  return r.status === 'pending' && isLastStep && r.max_increase_krw !== null && amountOf(r) > r.max_increase_krw
}

/** 끝난 신청에 "이번 달만"이라고 쓰면 오늘이 든 달로 읽힌다. 그래서 11월만처럼 달을 적는다. */
function periodLabel(r: BudgetRequest): string {
  if (r.period === 'permanent') return '계속'
  return r.status === 'pending' ? '이번 달만' : `${dayLabel(r.closed_at!).split('월')[0]}월만`
}

/** 금액 아래 한 줄. 언제까지 늘어나는지, 처리한 결과가 어떤지 */
function summary(r: BudgetRequest): string {
  if (r.status === 'pending') return r.period === 'this_month' ? `${dayLabel(monthEnd())}까지만 늘려 달라는 신청이에요.` : '이번 달부터 계속 늘려 달라는 신청이에요.'
  if (r.status !== 'approved') return `${periodLabel(r)} 늘려 달라고 신청한 금액이에요.`
  const cut = amountOf(r) < r.requested_amount_krw ? `신청한 ${won(r.requested_amount_krw)}에서 줄여서 승인했어요. ` : ''
  if (!r.ends_on) return `${cut}계속 적용돼요.`
  return `${cut}${dayLabel(r.ends_on)}${r.ends_on < today() ? '에 끝났어요.' : '까지 적용돼요.'}`
}

const hasSign = (r: BudgetRequest) => r.status === 'pending' || r.status === 'approved'
const amountLabel = (r: BudgetRequest) => `${hasSign(r) ? '+' : ''}${won(amountOf(r))}`

function Change({ request: r }: { request: BudgetRequest }) {
  const amount = amountOf(r)
  return (
    <>
      {r.monthly_limit_krw === null ? (
        <p className="notice warn">
          <span>
            지금 한도가 없는 직원이에요. <a href={BUDGET_PAGE}>예산 배분</a>에서 한도를 먼저 정해 주세요.
          </span>
        </p>
      ) : (
        <LimitChange used={r.used_krw} limit={r.monthly_limit_krw} after={r.monthly_limit_krw + amount} />
      )}
      <dl className="facts">
        <div>
          <dt>{r.user_name} 평소 한 달에 쓴 금액</dt>
          <dd>{r.average_used_krw === null ? '기록 없음' : won(r.average_used_krw)}</dd>
        </div>
        <div>
          <dt>{r.team_limit_name ?? r.organization_name} 이번 달 남은 한도</dt>
          <dd>{won(r.team_left_krw)}</dd>
        </div>
      </dl>
      {r.is_my_turn && isShort(r) && (
        <p className="notice warn">
          <span>
            팀 한도가 모자라서 {r.max_increase_krw! > 0 ? `${won(r.max_increase_krw)}까지만 승인할 수 있어요.` : '지금은 승인할 수 없어요.'}{' '}
            {r.approver_role === 'admin' ? (
              <>
                <a href={BUDGET_PAGE}>예산 배분</a>에서 조직 한도를 먼저 올려 주세요.
              </>
            ) : (
              '전체 예산을 맡은 AX 관리자에게 넘길 수 있어요.'
            )}
            {r.max_increase_krw! < r.team_left_krw! && <span className="small why">직원들에게 정해 준 한도를 모두 더한 금액도 팀 한도를 넘을 수 없어요.</span>}
          </span>
        </p>
      )}
    </>
  )
}

/** 예산 신청(A2-4~6). 직원이 낸 한도 증액 신청 */
export const BUDGET_REQUESTS: RequestView<BudgetRequest> = {
  intro: '직원이 AI 사용 한도를 늘려 달라고 보낸 신청이에요. 승인하거나 반려해 주세요.',
  load: (loginId, status, organizationId) => budgetApi(loginId).requests(status, organizationId),
  loadOne: (loginId, id) => budgetApi(loginId).request(id),
  row: (r) => ({ value: amountLabel(r), meta: [periodLabel(r), dayLabel(r.created_at)], warning: isShort(r) ? '팀 한도 부족' : undefined }),
  headline: (r) => <strong>{amountLabel(r)}</strong>,
  summary,
  changeTitle: '한도 변화',
  Change,
  approveButton: (r) => {
    const isStuck = isShort(r) && r.max_increase_krw === 0 // 금액을 줄여도 승인할 수 없다
    return {
      label: r.approver_role === 'team_lead' && isStuck ? '관리자에게 넘기기' : '승인하기',
      isDisabled: r.monthly_limit_krw === null || (r.approver_role === 'admin' && isStuck),
    }
  },
  Dialog: DecisionDialog,
}
