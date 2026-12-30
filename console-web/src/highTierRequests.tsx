import { type HighTierRequest, highTierApi } from './api'
import { dayLabel, today, won } from './format'
import { HighTierDialog } from './HighTierDialog'
import { Meter } from './Meter'
import type { RequestView } from './RequestBoard'

/** 승인하면 한 달에 쓸 것으로 예상되는 금액. 기록이 없으면 null */
const expected = (r: HighTierRequest) => (r.average_used_krw === null || r.extra_cost_krw === null ? null : r.average_used_krw + r.extra_cost_krw)

const isOverLimit = (r: HighTierRequest) => r.monthly_limit_krw !== null && (expected(r) ?? 0) > r.monthly_limit_krw

function periodLabel(r: HighTierRequest): string {
  if (r.status === 'approved' && r.ends_on! < today()) return `${dayLabel(r.ends_on!)}에 끝남`
  return `${dayLabel(r.ends_on ?? r.requested_ends_on)}까지`
}

function summary(r: HighTierRequest): string {
  const wanted = dayLabel(r.requested_ends_on)
  if (r.status === 'approved') {
    const changed = r.ends_on === r.requested_ends_on ? '' : `${wanted}까지 신청했고, 날짜를 바꿔 승인했어요. `
    return `${changed}${dayLabel(r.ends_on!)}${r.ends_on! < today() ? '에 끝났어요.' : '까지 고성능 모델이 답해요.'}`
  }
  if (r.previous_ends_on) return `${dayLabel(r.previous_ends_on)}에 끝나는 고성능 모델 사용을 ${wanted}까지 늘려 달라는 신청이에요.`
  return `이 업무를 ${wanted}까지 고성능 모델로 쓰고 싶다는 신청이에요.`
}

function Change({ request: r }: { request: HighTierRequest }) {
  const after = expected(r)
  const limit = r.monthly_limit_krw
  return (
    <>
      {!r.is_high_tier_on ? (
        <p className="notice warn">
          켜져 있는 고성능 모델이 없어서 지금은 승인할 수 없어요. AX 관리자가 AI 모델관리에서 모델을 켜면 승인할 수 있어요.
        </p>
      ) : after === null || limit === null ? (
        <p className="muted">{r.extra_cost_krw === null ? '이 업무에 쓴 금액을 알 수 없어서 추가 비용을 예상할 수 없어요.' : '비교할 월 한도가 없어요.'}</p>
      ) : (
        <div className="limit-change">
          {[
            { label: '평소 한 달', amount: r.average_used_krw!, prefix: '' },
            { label: '승인 후 예상', amount: after, prefix: '약 ' },
          ].map(({ label, amount, prefix }) => {
            const percent = Math.floor((amount / limit) * 100)
            return (
              <div key={label}>
                <span className="row">
                  <span>
                    <span className="muted">{label}</span> {prefix}
                    {won(amount)}
                  </span>
                  <span className={amount > limit ? 'over' : 'muted'}>월 한도의 {percent}%</span>
                </span>
                <Meter percent={percent} step={amount > limit ? 100 : 0} label={`${label} 금액의 한도 대비 비율`} />
              </div>
            )
          })}
        </div>
      )}
      <dl className="facts">
        <div>
          <dt>{r.previous_ends_on ? '지금보다 더 드는 비용' : '예상 추가 비용'}</dt>
          <dd>{r.extra_cost_krw === null ? '알 수 없음' : `한 달에 약 ${won(r.extra_cost_krw)}`}</dd>
        </div>
        <div>
          <dt>{r.user_name} 월 한도</dt>
          <dd>
            {won(limit)} {limit !== null && <span className="muted">(늘지 않아요)</span>}
          </dd>
        </div>
      </dl>
      {r.previous_ends_on && r.extra_cost_krw !== null && <p className="muted small">평소 금액에 이미 쓰고 있는 고성능 모델 비용이 들어 있을 수 있어요.</p>}
      {isOverLimit(r) && <p className="notice warn">승인하면 월 한도를 넘을 수 있어요. 한도를 넘으면 직원이 증액을 따로 신청해야 해요.</p>}
    </>
  )
}

/** 고성능 업무 신청(A3-12). 직원이 특정 업무에 고성능 모델을 쓰게 해 달라고 낸 신청 */
export const HIGH_TIER_REQUESTS: RequestView<HighTierRequest> = {
  intro: '직원이 특정 업무에 더 좋은 AI 모델(고성능 모델)을 쓰고 싶다고 보낸 신청이에요. 승인하면 정한 날까지 그 업무만 고성능 모델이 답해요.',
  load: (loginId, status, organizationId) => highTierApi(loginId).requests(status, organizationId),
  loadOne: (loginId, id) => highTierApi(loginId).request(id),
  row: (r) => ({
    value: r.work_name,
    meta: [...(r.previous_ends_on ? ['연장'] : []), periodLabel(r)],
    warning: isOverLimit(r) ? '월 한도를 넘을 수 있음' : undefined,
  }),
  headline: (r) => (
    <>
      <strong>{r.work_name}</strong> <span className="muted">{r.work_category} 분야</span>
    </>
  ),
  summary,
  changeTitle: '비용 변화',
  Change,
  approveButton: (r) => ({ label: '승인하기', isDisabled: !r.is_high_tier_on }),
  Dialog: HighTierDialog,
}
