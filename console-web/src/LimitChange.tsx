import { dollars } from './format'
import { Meter } from './Meter'

/** 지금 한도와 승인한 뒤 한도를 같은 자로 비교한다. 막대 길이가 한도, 진한 부분이 이번 달 쓴 금액이다. */
export function LimitChange({ used, limit, after }: { used: number; limit: number; after: number }) {
  return (
    <div className="limit-change">
      {[
        { label: '지금 한도', total: limit },
        { label: '승인 후 한도', total: after },
      ].map(({ label, total }) => {
        const percent = total > 0 ? Math.floor((used / total) * 100) : 100
        return (
          <div key={label}>
            <span className="row">
              <span>
                <span className="muted">{label}</span> {dollars(total)}
              </span>
              <span className="muted">
                {dollars(used)} 사용 ({percent}%)
              </span>
            </span>
            <div style={{ width: `${(total / after) * 100}%` }}>
              <Meter percent={percent} step={0} label={`${label} 사용률`} />
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** 한도가 없던 직원에게 새 한도를 정할 때. 이미 그만큼 썼으면 승인하자마자 막히므로 알린다 */
export function NewLimit({ amount, used }: { amount: number; used: number }) {
  return (
    <span className="new-limit">
      현재 한도 없음 → 승인 시 월 한도 {dollars(amount)} · 이번 달 사용 {dollars(used)}
      {amount <= used && <b className="over"> · 승인 즉시 사용 중단</b>}
    </span>
  )
}
