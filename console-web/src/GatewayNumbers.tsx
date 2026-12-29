import type { HomeBudget } from './api'
import { addDays, today } from './format'
import { pageLink } from './menu'
import { count, percent, sumBy, USAGE_PAGE, usageOf } from './UsagePage'
import { foundInfo } from './usageExample'

/** 홈 맨 위의 운영 지표. 통계총괄과 같은 자료로 센다. MVP의 request_logs에 저장되는 값만 쓴다. 연결할 때는 합계를 주는 API가 필요하다 */
export function GatewayNumbers({ budget, team }: { budget: HomeBudget; team?: string }) {
  const all = usageOf(budget).filter((r) => !team || r.team === team)
  const [now, before] = [today(), addDays(today(), -1)].map((day) => all.filter((r) => r.day === day))
  const total = sumBy(now, () => '전체')[0]
  const { blocked, masked } = foundInfo(now)
  const numbers: [label: string, value: string, note: string][] = [
    ['요청 수', count(total.requests), `이전 24시간 ${count(sumBy(before, () => '전체')[0].requests)}`],
    ['응답 실패율', percent(total.failed, total.requests), `실패 ${count(total.failed)}`],
    ['평균 응답 시간', `${(total.latencyMs / (total.requests - total.failed) / 1000).toFixed(1)}초`, '응답을 완료한 요청 기준'],
    ['개인정보 탐지', count(blocked + masked), `차단 ${count(blocked)}, 마스킹 ${count(masked)}`],
  ]
  return (
    <section className="card gateway-card">
      <div className="card-head">
        <h2>
          운영 지표 <span className="muted">최근 24시간</span>
        </h2>
        <a className="fixed" href={pageLink(USAGE_PAGE)}>
          통계 보기
        </a>
      </div>
      <dl className="gateway-numbers">
        {numbers.map(([label, value, note]) => (
          <div key={label}>
            <dt className="muted">{label}</dt>
            <dd>
              <strong>{value}</strong>
              <span className="small muted">{note}</span>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}
