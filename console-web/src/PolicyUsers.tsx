import { pageLink } from './menu'
import { POLICY_PAGE } from './PolicyPage'
import type { Policy } from './policyExample'

/** 가드레일이나 별칭을 사용하는 정책. 켜진 정책을 먼저 보여 주고, 꺼진 정책은 지금 적용되지 않는다고 알려 준다 */
export function PolicyUsers({ policies }: { policies: Policy[] }) {
  return (
    <span className="guard-users">
      <span className="phone-only muted">사용하는 정책</span>
      {[...policies]
        .sort((a, b) => Number(b.isOn) - Number(a.isOn))
        .map((policy) => (
          <span key={policy.id}>
            <a href={pageLink(POLICY_PAGE, policy.id)}>{policy.name}</a>
            {!policy.isOn && <span className="small muted"> 꺼짐</span>}
          </span>
        ))}
      {policies.length === 0 && <span className="muted">없음</span>}
    </span>
  )
}
