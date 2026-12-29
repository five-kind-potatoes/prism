import { consoleApi } from './consoleApi'
import { addDays, today } from './format'
import { useLoad, Waiting } from './load'
import { pageLink } from './menu'
import { count, percent, seconds, USAGE_PAGE } from './UsagePage'

/** 홈 맨 위의 운영 지표. 통계총괄과 같은 방법으로 센 오늘의 값이다 */
export function GatewayNumbers() {
  const loaded = useLoad(() => consoleApi.stats(addDays(today(), -1), today()))
  if (!loaded.data)
    return (
      <section className="card gateway-card gateway-waiting">
        <h2>운영 지표</h2>
        <Waiting {...loaded} />
      </section>
    )
  const [before, now] = loaded.data.days
  const numbers: [label: string, value: string, note: string][] = [
    ['요청 수', count(now.requests), `어제 하루 ${count(before.requests)}`],
    ['응답 실패율', percent(now.failed, now.requests), `실패 ${count(now.failed)}`],
    ['평균 응답 시간', seconds(now.average_latency_ms), '응답을 완료한 요청 기준'],
    ['개인정보 탐지', count(now.blocked + now.masked), `차단 ${count(now.blocked)}, 마스킹 ${count(now.masked)}`],
  ]
  return (
    <section className="card gateway-card">
      <div className="card-head">
        <h2>
          운영 지표 <span className="muted">오늘</span>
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
