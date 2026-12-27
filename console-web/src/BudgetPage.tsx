import { useEffect, useState } from 'react'
import { budgetApi, type LimitStep, type Organization, type OrganizationUsers, type User } from './api'
import { monthLabel, won } from './format'
import { type Edit, LimitDialog } from './LimitDialog'
import type { Login } from './tempLogin'

export function BudgetPage({ login }: { login: Login }) {
  const isAdmin = login.role === 'admin'
  const [organizations, setOrganizations] = useState<Organization[] | null>(null)
  const [selectedId, setSelectedId] = useState(login.organizationId)
  const [detail, setDetail] = useState<OrganizationUsers | null>(null)
  const [error, setError] = useState('')
  const [edit, setEdit] = useState<Edit | null>(null)
  const [version, setVersion] = useState(0) // 저장할 때마다 올려서 다시 읽는다

  useEffect(() => {
    let isOld = false // 조직을 빠르게 바꿔 눌렀을 때 늦게 온 옛 응답을 버린다
    const api = budgetApi(login.id)
    Promise.all([isAdmin ? api.organizations() : null, api.users(selectedId)])
      .then(([list, users]) => {
        if (isOld) return
        setOrganizations(list)
        setDetail(users)
        setError('')
      })
      .catch((reason: Error) => !isOld && setError(reason.message))
    return () => {
      isOld = true
    }
  }, [login.id, isAdmin, selectedId, version])

  const api = budgetApi(login.id)

  return (
    <>
      {error && (
        <p role="alert" className="notice danger">
          {error} <button onClick={() => setVersion(version + 1)}>다시 불러오기</button>
        </p>
      )}
      {!error && !detail && <p className="muted">불러오는 중</p>}

      {organizations && (
        <section>
          <h2>조직별 월 한도</h2>
          <p className="muted">조직 이름을 누르면 아래에 직원별 한도가 보여요.</p>
          <div className="card">
            <table>
              <thead>
                <tr>
                  <th>조직</th>
                  <th className="number">월 한도</th>
                  <th>쓴 금액</th>
                  <th className="number">나눠 준 금액</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {inTreeOrder(organizations).map(({ organization: o, depth }) => (
                  <tr key={o.organization_id} className={o.organization_id === selectedId ? 'selected' : ''}>
                    <td style={{ paddingLeft: 20 + depth * 24 }}>
                      <button
                        className="link"
                        aria-pressed={o.organization_id === selectedId}
                        onClick={() => setSelectedId(o.organization_id)}
                      >
                        {o.name}
                      </button>
                    </td>
                    <td className="number">
                      {won(o.monthly_limit_krw)}
                      {o.scheduled.map((s) => (
                        <div key={s.start_month} className="muted small">
                          {monthLabel(s.start_month)}부터 {won(s.monthly_limit_krw)}
                        </div>
                      ))}
                    </td>
                    <td>
                      <Usage {...o} />
                    </td>
                    <td className="number">
                      {won(o.allocated_krw)}
                      {o.unallocated_krw !== null && <div className="muted small">남음 {won(o.unallocated_krw)}</div>}
                    </td>
                    <td className="number">
                      <button
                        aria-label={`${o.name} 월 한도 수정`}
                        onClick={() =>
                          setEdit({
                            title: `${o.name} 월 한도`,
                            description: '아래 조직 한도의 합은 이 한도를 넘을 수 없어요.',
                            amount: o.monthly_limit_krw,
                            hasStartMonth: true,
                            save: (amount, month, ok) => api.setOrganization(o.organization_id, amount, month, ok),
                          })
                        }
                      >
                        한도 수정
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {detail && (
        <section>
          <h2>{detail.organization.name} 직원별 한도</h2>
          <div className="card default-limit">
            <div>
              <strong>기본 한도: {won(detail.organization.member_default_krw)}</strong>
              <div className="muted small">개인 한도가 없는 직원에게 적용돼요. 팀 월 한도: {won(detail.organization.monthly_limit_krw)}</div>
            </div>
            {isAdmin && (
              <button
                onClick={() =>
                  setEdit({
                    title: `${detail.organization.name} 기본 한도`,
                    description: '개인 한도가 없는 직원에게 이번 달부터 적용돼요.',
                    amount: detail.organization.member_default_krw,
                    save: (amount, _, ok) => api.setDefault(detail.organization.organization_id, amount, ok),
                  })
                }
              >
                기본 한도 수정
              </button>
            )}
          </div>
          <div className="card">
            {detail.users.length === 0 ? (
              <p className="muted empty">이 조직에 바로 속한 직원이 없어요.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>직원</th>
                    <th className="number">월 한도</th>
                    <th>쓴 금액</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {detail.users.map((user) => (
                    <UserRow
                      key={user.user_id}
                      user={user}
                      canEdit={isAdmin || user.user_id !== login.id}
                      onEdit={() =>
                        setEdit({
                          title: `${user.name} 개인 한도`,
                          description: '이번 달부터 적용돼요.',
                          amount: user.monthly_limit_krw,
                          save: (amount, _, ok) => api.setUser(user.user_id, amount, ok),
                        })
                      }
                      onReset={() =>
                        setEdit({
                          title: `${user.name} 개인 한도 지우기`,
                          description: `개인 한도를 지우고 팀 기본 한도(${won(detail.organization.member_default_krw)})로 되돌려요.`,
                          amount: null,
                          isReset: true,
                          save: (_, __, ok) => api.resetUser(user.user_id, ok),
                        })
                      }
                    />
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      )}

      {edit && (
        <LimitDialog
          edit={edit}
          onClose={() => setEdit(null)}
          onSaved={() => {
            setEdit(null)
            setVersion(version + 1)
          }}
        />
      )}
    </>
  )
}

function UserRow({ user, canEdit, onEdit, onReset }: { user: User; canEdit: boolean; onEdit: () => void; onReset: () => void }) {
  return (
    <tr>
      <td>{user.name}</td>
      <td className="number">
        {won(user.monthly_limit_krw)}
        {user.source && <div className="muted small">{user.source === 'user' ? '개인 한도' : '기본 한도'}</div>}
      </td>
      <td>
        <Usage {...user} />
      </td>
      <td className="number">
        {canEdit ? (
          <>
            {user.source === 'user' && (
              <button aria-label={`${user.name} 기본 한도로 되돌리기`} onClick={onReset}>
                기본 한도로
              </button>
            )}{' '}
            <button aria-label={`${user.name} 개인 한도 수정`} onClick={onEdit}>
              한도 수정
            </button>
          </>
        ) : (
          <span className="muted small">본인 한도는 바꿀 수 없어요</span>
        )}
      </td>
    </tr>
  )
}

function Usage(props: { used_krw: number; usage_percent: number | null; limit_step: LimitStep }) {
  const { used_krw, usage_percent, limit_step } = props
  return (
    <div className={`usage step-${limit_step}`}>
      <span>
        {won(used_krw)}
        {usage_percent !== null && ` (${usage_percent}%)`}
        {limit_step > 0 && <span className="badge">{limit_step === 100 ? '한도 도달' : `${limit_step}% 이상`}</span>}
      </span>
      {usage_percent !== null && (
        <div className="bar">
          <div style={{ width: `${Math.min(usage_percent, 100)}%` }} />
        </div>
      )}
    </div>
  )
}

/** 상위 조직 바로 아래에 하위 조직이 오도록 순서를 바꾼다. */
function inTreeOrder(organizations: Organization[], parentId: number | null = null, depth = 0): { organization: Organization; depth: number }[] {
  return organizations
    .filter((o) => o.parent_id === parentId)
    .flatMap((organization) => [
      { organization, depth },
      ...inTreeOrder(organizations, organization.organization_id, depth + 1),
    ])
}
