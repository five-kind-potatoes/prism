import { CalendarClock, Check, ChevronRight, Pencil, RotateCcw } from 'lucide-react'
import { type CSSProperties, useEffect, useRef, useState } from 'react'
import { budgetApi, type Organization, type OrganizationUsers, type User } from './api'
import { monthLabel, won } from './format'
import { type Edit, LimitDialog } from './LimitDialog'
import { Meter, Status } from './Meter'
import type { Login } from './tempLogin'

/** organizationId는 홈에서 누른 조직이다 */
export function BudgetPage({ login, organizationId }: { login: Login; organizationId?: number }) {
  const isAdmin = login.role === 'admin'
  const [organizations, setOrganizations] = useState<Organization[] | null>(null)
  const [selectedId, setSelectedId] = useState((isAdmin && organizationId) || login.organizationId)
  const [detail, setDetail] = useState<OrganizationUsers | null>(null)
  const [error, setError] = useState('')
  const [edit, setEdit] = useState<Edit | null>(null)
  const [version, setVersion] = useState(0) // 저장할 때마다 올려서 다시 읽는다
  const [isSaved, setIsSaved] = useState(false)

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

  useEffect(() => {
    if (!isSaved) return
    const timer = setTimeout(() => setIsSaved(false), 2500)
    return () => clearTimeout(timer)
  }, [isSaved, version])

  const detailArea = useRef<HTMLDivElement>(null)
  function showDetail() {
    // 좁은 화면에서는 상세가 목록 아래에 있어서 그쪽으로 옮겨 준다
    if (matchMedia('(max-width: 1000px)').matches) detailArea.current?.scrollIntoView({ block: 'start' })
  }
  function select(id: number) {
    setSelectedId(id)
    showDetail()
  }
  const isLoaded = detail !== null
  useEffect(() => {
    if (isLoaded && organizationId) showDetail() // 홈에서 조직을 눌러 들어왔을 때
  }, [isLoaded, organizationId])

  const selected = organizations?.find((o) => o.organization_id === selectedId)

  return (
    <>
      {error && (
        <p role="alert" className="notice danger page-error">
          {error}
          <button onClick={() => setVersion(version + 1)}>다시 불러오기</button>
        </p>
      )}
      {!error && !detail && <p className="muted">불러오는 중</p>}

      {organizations && <Summary organizations={organizations} onSelect={select} />}

      <div className={organizations ? 'split' : ''}>
        {organizations && <OrganizationTree organizations={organizations} selectedId={selectedId} onSelect={select} />}
        {detail && (
          <div className="card" ref={detailArea}>
            {selected && <OrganizationCard organization={selected} all={organizations!} login={login} onEdit={setEdit} onSelect={select} />}
            {detail.organization.organization_id === selectedId && <Members detail={detail} login={login} onEdit={setEdit} />}
          </div>
        )}
      </div>

      {edit && (
        <LimitDialog
          edit={edit}
          onClose={() => setEdit(null)}
          onSaved={() => {
            setEdit(null)
            setIsSaved(true)
            setVersion(version + 1)
          }}
        />
      )}
      <div role="status" className="toast-area">
        {isSaved && (
          <span className="toast">
            <Check size={16} aria-hidden /> 저장했어요
          </span>
        )}
      </div>
    </>
  )
}

/** 맨 위 요약 한 줄: 전체 사용 금액, 안 나눠 준 금액, 한도에 가까운 조직 */
function Summary({ organizations, onSelect }: { organizations: Organization[]; onSelect: (id: number) => void }) {
  const top = organizations.find((o) => o.parent_id === null)
  if (!top) return null
  const alerts = organizations.filter((o) => o.limit_step > 0).sort((a, b) => b.usage_percent! - a.usage_percent!)
  return (
    <dl className="card summary">
      <div>
        <dt>이번 달 쓴 금액</dt>
        <dd>{won(top.used_krw)}</dd>
        <dd className="note">{top.usage_percent === null ? '월 한도 없음' : `월 한도 ${won(top.monthly_limit_krw)}의 ${top.usage_percent}%`}</dd>
      </div>
      <div>
        <dt>팀에 나눠 준 한도</dt>
        <dd>{won(top.allocated_krw)}</dd>
      </div>
      <div>
        <dt>{top.unallocated_krw !== null && top.unallocated_krw < 0 ? '한도보다 더 나눠 준 금액' : '안 나눠 준 한도'}</dt>
        <dd className={top.unallocated_krw !== null && top.unallocated_krw < 0 ? 'over' : ''}>
          {top.unallocated_krw === null ? '-' : won(Math.abs(top.unallocated_krw))}
        </dd>
      </div>
      <div>
        <dt>한도의 80% 이상 쓴 조직</dt>
        <dd className="alerts">
          {alerts.length === 0 && '없음'}
          {alerts.slice(0, 2).map((o) => (
            <button key={o.organization_id} className={`link step-text-${o.limit_step}`} onClick={() => onSelect(o.organization_id)}>
              {o.name} {o.usage_percent}%
              <ChevronRight size={14} aria-hidden />
            </button>
          ))}
          {alerts.length > 2 && <span className="muted">외 {alerts.length - 2}곳</span>}
        </dd>
      </div>
    </dl>
  )
}

function OrganizationTree(props: { organizations: Organization[]; selectedId: number; onSelect: (id: number) => void }) {
  const { organizations, selectedId, onSelect } = props
  return (
    <section className="card tree" aria-label="조직 목록">
      <h2>조직</h2>
      {inTreeOrder(organizations).map(({ organization: o, depth }) => (
        <button
          key={o.organization_id}
          className="node"
          style={{ '--depth': depth } as CSSProperties}
          aria-pressed={o.organization_id === selectedId}
          onClick={() => onSelect(o.organization_id)}
        >
          <span className="row">
            <span>{o.name}</span>
            <span className={`fixed ${o.limit_step > 0 ? `step-text-${o.limit_step}` : 'muted'}`}>
              {o.usage_percent === null ? '한도 없음' : `${o.usage_percent}%`}
            </span>
          </span>
          <Meter percent={o.usage_percent} step={o.limit_step} label={`${o.name} 한도 사용률`} />
          <span className="small muted">
            {won(o.used_krw)}
            {o.monthly_limit_krw !== null && ` / ${won(o.monthly_limit_krw)}`}
          </span>
        </button>
      ))}
    </section>
  )
}

function OrganizationCard(props: {
  organization: Organization
  all: Organization[]
  login: Login
  onEdit: (edit: Edit) => void
  onSelect: (id: number) => void
}) {
  const { organization: o, all, login, onEdit, onSelect } = props
  const children = all.filter((child) => child.parent_id === o.organization_id)
  const left = o.monthly_limit_krw === null ? null : o.monthly_limit_krw - o.used_krw
  return (
    <section>
      <div className="card-head">
        <h2>
          {o.name} <Status step={o.limit_step} />
        </h2>
        <button
          className="primary"
          onClick={() =>
            onEdit({
              title: `${o.name} 월 한도`,
              amount: o.monthly_limit_krw,
              used: o.used_krw,
              hasStartMonth: true,
              save: (amount, month, ok) => budgetApi(login.id).setOrganization(o.organization_id, amount, month, ok),
            })
          }
        >
          <Pencil size={14} aria-hidden /> 월 한도 수정
        </button>
      </div>

      <div className="muted small">이번 달 쓴 금액{children.length > 0 && ' (아래 조직이 쓴 금액 포함)'}</div>
      <div className="figures">
        <p>
          <strong>{won(o.used_krw)}</strong> <span className="muted">{o.monthly_limit_krw === null ? '사용, 한도 없음' : `/ ${won(o.monthly_limit_krw)}`}</span>
        </p>
        {left !== null && (
          <p className={left < 0 ? 'over' : 'muted'}>
            {won(Math.abs(left))} {left < 0 ? '넘게 썼어요' : '더 쓸 수 있어요'}
          </p>
        )}
      </div>
      {o.usage_percent !== null && (
        <>
          <Meter percent={o.usage_percent} step={o.limit_step} label="이번 달 한도 사용률" hasTicks />
          <div className="scale small muted" aria-hidden>
            <span>{o.usage_percent}% 사용</span>
            <span style={{ left: '80%' }}>80%</span>
            <span style={{ left: '90%' }}>90%</span>
          </div>
        </>
      )}

      {o.scheduled.map((s) => (
        <p key={s.start_month} className="scheduled">
          <CalendarClock size={16} aria-hidden />
          {monthLabel(s.start_month)}부터 월 한도가 {won(s.monthly_limit_krw)}으로 바뀌어요
        </p>
      ))}

      {children.length > 0 && <Allocation organization={o} items={children} onSelect={onSelect} />}
    </section>
  )
}

/** 상위 한도를 아래 조직에 어떻게 나눴는지 같은 길이 기준으로 비교한다. */
function Allocation({ organization: o, items, onSelect }: { organization: Organization; items: Organization[]; onSelect: (id: number) => void }) {
  // 상위 한도가 없으면 나눠 준 합계를 100%로 본다
  const total = Math.max(o.monthly_limit_krw ?? 0, o.allocated_krw, 1)
  const share = (amount: number) => (amount / total) * 100
  return (
    <div className="allocation">
      <h3>아래 조직에 나눠 준 한도 {won(o.allocated_krw)}</h3>
      <p className="muted small">각 조직이 쓸 수 있는 최대 금액이에요. 아직 쓴 금액이 아니에요.</p>
      {items.map((child) => (
        <button key={child.organization_id} className="share" onClick={() => onSelect(child.organization_id)}>
          <span>{child.name}</span>
          <span className="track">
            {child.monthly_limit_krw !== null && <span style={{ width: `${share(child.monthly_limit_krw)}%` }} />}
          </span>
          <span className="number">
            {won(child.monthly_limit_krw)}
            {child.monthly_limit_krw !== null && <span className="muted"> {Math.round(share(child.monthly_limit_krw))}%</span>}
          </span>
        </button>
      ))}
      {o.unallocated_krw !== null && (
        <div className="share rest">
          <span>{o.unallocated_krw < 0 ? '넘게 나눠 준 한도' : '안 나눠 준 한도'}</span>
          <span className="track">{o.unallocated_krw > 0 && <span style={{ width: `${share(o.unallocated_krw)}%` }} />}</span>
          <span className={`number ${o.unallocated_krw < 0 ? 'over' : ''}`}>
            {won(Math.abs(o.unallocated_krw))}
            {o.unallocated_krw >= 0 && <span className="muted"> {Math.round(share(o.unallocated_krw))}%</span>}
          </span>
        </div>
      )}
    </div>
  )
}

function Members({ detail, login, onEdit }: { detail: OrganizationUsers; login: Login; onEdit: (edit: Edit) => void }) {
  const isAdmin = login.role === 'admin'
  const { organization: o, users } = detail
  const api = budgetApi(login.id)
  return (
    <section>
      <div className="card-head">
        <div>
          <h2>
            {isAdmin ? '직원별 한도' : `${o.name} 직원별 한도`} <span className="muted">{users.length}명</span>
          </h2>
          {!isAdmin && (
            <p className="muted">
              직원 사용 합계 {won(users.reduce((sum, user) => sum + user.used_krw, 0))} / 팀 월 한도 {won(o.monthly_limit_krw)}
            </p>
          )}
        </div>
      </div>
      <div className="default-limit">
        <div>
          기본 한도: {o.member_default_krw === null ? '없음' : won(o.member_default_krw)}
          <div className="muted small">개인 한도가 없는 직원에게 적용돼요</div>
        </div>
        {isAdmin && (
          <button
            aria-label="기본 한도 수정"
            onClick={() =>
              onEdit({
                title: `${o.name} 기본 한도`,
                description: '개인 한도가 없는 직원에게 이번 달부터 적용돼요.',
                amount: o.member_default_krw,
                save: (amount, _, ok) => api.setDefault(o.organization_id, amount, ok),
              })
            }
          >
            수정
          </button>
        )}
      </div>
      {users.length === 0 && <p className="muted empty">이 조직에 바로 속한 직원이 없어요.</p>}
      <ul className="members">
        {[...users]
          .sort((a, b) => (b.usage_percent ?? -1) - (a.usage_percent ?? -1))
          .map((user) => (
            <Member
              key={user.user_id}
              user={user}
              isSelf={!isAdmin && user.user_id === login.id}
              onEdit={() =>
                onEdit({
                  title: `${user.name} 개인 한도`,
                  description: '이번 달부터 적용돼요.',
                  amount: user.monthly_limit_krw,
                  used: user.used_krw,
                  save: (amount, _, ok) => api.setUser(user.user_id, amount, ok),
                })
              }
              onReset={() =>
                onEdit({
                  title: `${user.name} 기본 한도로 되돌리기`,
                  description: `개인 한도를 지우고 기본 한도(${won(o.member_default_krw)})로 되돌려요.`,
                  amount: null,
                  isReset: true,
                  save: (_, __, ok) => api.resetUser(user.user_id, ok),
                })
              }
            />
          ))}
      </ul>
    </section>
  )
}

function Member({ user, isSelf, onEdit, onReset }: { user: User; isSelf: boolean; onEdit: () => void; onReset: () => void }) {
  return (
    <li>
      <div>
        {user.name}
        {isSelf && <span className="muted"> (본인)</span>}
        <div className="muted small">
          {user.source === 'user' ? '개인 한도' : user.source === 'member_default' ? '기본 한도' : '한도 없음'}
        </div>
      </div>
      <div className="use">
        <span className="row">
          <span>
            {won(user.used_krw)}
            {user.monthly_limit_krw !== null && <span className="muted"> / {won(user.monthly_limit_krw)}</span>}
          </span>
          <span className="rate">
            <Status step={user.limit_step} />
            {user.usage_percent !== null && (
              <span className={user.limit_step > 0 ? `step-text-${user.limit_step}` : 'muted'}>{user.usage_percent}%</span>
            )}
          </span>
        </span>
        <Meter percent={user.usage_percent} step={user.limit_step} label={`${user.name} 한도 사용률`} />
      </div>
      <div className="tools">
        {isSelf ? (
          <span className="muted small">수정 불가</span>
        ) : (
          <>
            {user.source === 'user' && (
              <button className="icon" title="기본 한도로 되돌리기" aria-label={`${user.name} 기본 한도로 되돌리기`} onClick={onReset}>
                <RotateCcw size={16} aria-hidden />
              </button>
            )}
            <button className="icon" title="한도 수정" aria-label={`${user.name} 개인 한도 수정`} onClick={onEdit}>
              <Pencil size={16} aria-hidden />
            </button>
          </>
        )}
      </div>
    </li>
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
