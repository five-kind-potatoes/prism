import { can } from './login'
import { pageLink } from './menu'
import { POLICY_PAGE, shown } from './policyText'

/** 예산이나 조직을 고정한 곳. 볼 수 있으면 전사 정책의 그 설정으로 이어진다 */
export const PolicyLock = ({ kind }: { kind: 'budget' | 'org' }) =>
  can('policy.view') ? (
    <a
      href={pageLink(POLICY_PAGE)}
      onClick={() => {
        shown.tab = 'company'
        shown.card = kind === 'budget' ? 4 : 5
      }}
    >
      전사 정책에서 고정
    </a>
  ) : (
    <b>전사 정책에서 고정</b>
  )
