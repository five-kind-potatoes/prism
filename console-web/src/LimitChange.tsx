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
