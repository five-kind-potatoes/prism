import { ChevronRight, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { teamOf } from './aiExample'
import { DeletePolicy } from './DeletePolicy'
import { pageLink } from './menu'
import { POLICY_PAGE } from './PolicyPage'
import { BASE_ID, ON_LIMIT, type Policy, TEAMS, teamsOf } from './policyExample'
import { addPolicy, isChanged, policyOf, store } from './policyStore'
import { ALIAS_PAGE } from './PolicyModels'
import { SwitchPolicy } from './SwitchPolicy'
import type { Login } from './tempLogin'

/** 만들어진 정책과, 팀마다 지금 적용되는 정책을 본다. 정책을 누르면 정책관리에서 열린다 */
export function PolicyListPage({ login }: { login: Login }) {
  const ownTeam = teamOf(login) // 팀장은 자기 팀에 적용할 수 있는 정책만 본다
  const [switching, setSwitching] = useState<Policy | null>(null)
  const [deleting, setDeleting] = useState<Policy | null>(null)
  const { policies } = store.applied
  // 사용하지 않는 정책은 적용하기 전이라도 고친 이름과 값을 보여 준다
  const latest = policies.map((policy) => (policy.isOn ? policy : { ...store.draft.policies.find(({ id }) => id === policy.id)!, isOn: false }))
  const shown = latest.filter((policy) => !ownTeam || teamsOf(policy).includes(ownTeam))
  return (
    <>
      <section className="card policy-card">
        <div className="card-head">
          <h2>
            정책 <span className="muted">{shown.length}</span>
          </h2>
          {!ownTeam && (
            <button className="primary" onClick={() => (location.hash = pageLink(POLICY_PAGE, addPolicy()))}>
              <Plus size={16} aria-hidden /> 새 정책
            </button>
          )}
        </div>
        <div className={ownTeam ? 'policy-table' : 'policy-table can-delete'}>
          <div className="small muted" aria-hidden>
            <span>
              <span>정책 이름</span>
              <span>적용 대상</span>
              <span>예산 초과 시</span>
              <span>팀 분당 한도</span>
            </span>
            <span>상태</span>
          </div>
          <ul className="rows">
            {shown.map((policy) => (
              <li key={policy.id}>
                <a href={pageLink(POLICY_PAGE, policy.id)}>
                  <span>
                    <b>{policy.name}</b>
                    {isChanged(policy.id) && <span className="small policy-changed policy-note">적용 전 변경 있음</span>}
                  </span>
                  <span>{policy.target}</span>
                  <span>
                    <span className="phone-only muted">예산 초과 시 </span>
                    {ON_LIMIT[policy.onLimit][0]}
                  </span>
                  <span>
                    요청 {policy.requestsPerMinute.toLocaleString('ko-KR')}, 토큰 {policy.tokensPerMinute.toLocaleString('ko-KR')}
                  </span>
                  <ChevronRight size={16} aria-hidden />
                </a>
                {ownTeam || policy.id === BASE_ID ? (
                  <span className={policy.isOn ? 'policy-state' : 'policy-state muted'} title={policy.id === BASE_ID ? '다른 정책이 없는 팀에 적용돼서 끌 수 없어요' : undefined}>
                    {policy.id === BASE_ID ? '항상 사용' : policy.isOn ? '사용 중' : '사용 안 함'}
                  </span>
                ) : (
                  <button role="switch" aria-checked={policy.isOn} aria-label={`${policy.name} 사용`} className="policy-state policy-switch" onClick={() => setSwitching(policy)}>
                    <i aria-hidden />
                    <span className={policy.isOn ? '' : 'muted'}>{policy.isOn ? '사용 중' : '사용 안 함'}</span>
                  </button>
                )}
                {!ownTeam && policy.id !== BASE_ID && (
                  <button className="icon" aria-label={`${policy.name} 삭제`} title="삭제" onClick={() => setDeleting(policy)}>
                    <Trash2 size={16} aria-hidden />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      </section>
      <div className="policy-two">
        <section className="card">
          <h2>팀별 적용 정책</h2>
          <p className="muted">팀 정책이 없으면 모든 팀 정책을 따라요.</p>
          <dl className="policy-common">
            {(ownTeam ? [ownTeam] : TEAMS).map((team) => (
              <div key={team}>
                <dt>{team}</dt>
                <dd>
                  {policyOf(team).name} <span className="muted">가드레일 {Object.keys(policyOf(team).guards).length}개, 별칭 {Object.keys(policyOf(team).models).length}개</span>
                </dd>
              </div>
            ))}
          </dl>
        </section>
        <section className="card">
          <h2>모델 별칭</h2>
          <p className="muted">
            모든 정책이 함께 쓰는 연결 모델이에요. <a href={pageLink(ALIAS_PAGE)}>모델 별칭</a>에서 바꿔요.
          </p>
          <dl className="policy-common">
            {store.aliases.map(({ name, model }) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{model}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
      {switching && <SwitchPolicy policy={switching} onClose={() => setSwitching(null)} />}
      {deleting && <DeletePolicy policy={deleting} onClose={() => setDeleting(null)} onDeleted={() => setDeleting(null)} />}
    </>
  )
}
