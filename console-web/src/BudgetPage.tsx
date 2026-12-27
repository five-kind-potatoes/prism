import { CalendarClock, Check, ChevronRight, Pencil, RotateCcw } from 'lucide-react'
import { type CSSProperties, useEffect, useRef, useState } from 'react'
import { budgetApi, type Organization, type OrganizationUsers, type User } from './api'
import { monthLabel, nextMonths, won } from './format'
import { type Edit, LimitDialog } from './LimitDialog'
import { Meter, Status } from './Meter'
import type { Login } from './tempLogin'

export function BudgetPage({ login }: { login: Login }) {
  const isAdmin = login.role === 'admin'
  const [organizations, setOrganizations] = useState<Organization[] | null>(null)
  const [selectedId, setSelectedId] = useState(login.organizationId)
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
  function select(id: number) {
    setSelectedId(id)
    // 좁은 화면에서는 상세가 목록 아래에 있어서 그쪽으로 옮겨 준다
    if (matchMedia('(max-width: 1000px)').matches) detailArea.current?.scrollIntoView({ block: 'start' })
  }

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
          <div className="stack" ref={detailArea}>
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

/** 맨 위 요약: 전체 사용 금액, 안 나눠 준 금액, 확인이 필요한 조직 */
function Summary({ organizations, onSelect }: { organizations: Organization[]; onSelect: (id: number) => void }) {
  const top = organizations.find((o) => o.parent_id === null)
  if (!top) return null
  const alerts = organizations.filter((o) => o.limit_step > 0).sort((a, b) => b.usage_percent! - a.usage_percent!)
  return (
    <div className="summary">
      <div className="card hero">
        <span className="label">{monthLabel(nextMonths()[0])} 전체 사용 금액</span>
        <strong>{won(top.used_krw)}</strong>
        <Meter percent={top.usage_percent} step={top.limit_step} label="전체 한도 사용률" />
        <span className="muted small">
          {top.usage_percent === null ? '전체 한도가 없어요' : `전체 한도 ${won(top.monthly_limit_krw)}의 ${top.usage_percent}%`}
        </span>
      </div>
      <div className="card">
        <span className="label">아직 안 나눠 준 금액</span>
        <strong className={top.unallocated_krw !== null && top.unallocated_krw < 0 ? 'over' : ''}>
          {top.unallocated_krw === null ? '-' : won(top.unallocated_krw)}
        </strong>
        <span className="muted small">아래 조직에 {won(top.allocated_krw)}을 나눠 줬어요</span>
      </div>
      <div className="card">
        <span className="label">확인이 필요한 조직</span>
        <strong>{alerts.length}곳</strong>
        {alerts.length === 0 && <span className="muted small">한도의 80%를 넘은 조직이 없어요</span>}
        <div className="alerts">
          {alerts.slice(0, 2).map((o) => (
            <button key={o.organization_id} onClick={() => onSelect(o.organization_id)}>
              {o.name} {o.usage_percent}%
              <ChevronRight size={14} aria-hidden />
            </button>
          ))}
          {alerts.length > 2 && <span className="muted small">외 {alerts.length - 2}곳</span>}
        </div>
      </div>
    </div>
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
            <b>{o.name}</b>
            {o.usage_percent === null ? <span className="muted small">한도 없음</span> : <b className="percent">{o.usage_percent}%</b>}
          </span>
          <Meter percent={o.usage_percent} step={o.limit_step} label={`${o.name} 한도 사용률`} />
          <span className="row small muted">
            <span>{won(o.used_krw)}</span>
            {o.monthly_limit_krw !== null && <span>{won(o.monthly_limit_krw)}</span>}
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
  const parent = all.find((p) => p.organization_id === o.parent_id)
  const children = all.filter((child) => child.parent_id === o.organization_id)
  const left = o.monthly_limit_krw === null ? null : o.monthly_limit_krw - o.used_krw
  return (
    <section className="card">
      <div className="card-head">
        <div>
          {parent && (
            <button className="link small" onClick={() => onSelect(parent.organization_id)}>
              {parent.name}
              <ChevronRight size={13} aria-hidden />
            </button>
          )}
          <h2>
            {o.name} <Status step={o.limit_step} />
          </h2>
        </div>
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

      <div className="figures">
        <div>
          <span className="label">쓴 금액</span>
          <strong>{won(o.used_krw)}</strong>
        </div>
        <div>
          <span className="label">{left !== null && left < 0 ? '넘은 금액' : '남은 금액'}</span>
          <strong className={left !== null && left < 0 ? 'over' : ''}>{left === null ? '-' : won(Math.abs(left))}</strong>
        </div>
        <div>
          <span className="label">월 한도</span>
          <strong>{won(o.monthly_limit_krw)}</strong>
        </div>
      </div>
      {o.usage_percent !== null && (
        <div className="big-meter">
          <Meter percent={o.usage_percent} step={o.limit_step} label="이번 달 한도 사용률" hasTicks />
          <div className="scale small muted" aria-hidden>
            <span>{o.usage_percent}% 사용</span>
            <span style={{ left: '80%' }}>80</span>
            <span style={{ left: '90%' }}>90</span>
          </div>
        </div>
      )}

      {o.scheduled.map((s) => (
        <p key={s.start_month} className="notice info">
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
      <h3>아래 조직에 나눠 준 한도</h3>
      {items.map((child) => (
        <button key={child.organization_id} className="share" onClick={() => onSelect(child.organization_id)}>
          <span>{child.name}</span>
          <span className="track">
            {child.monthly_limit_krw !== null && <span style={{ width: `${share(child.monthly_limit_krw)}%` }} />}
          </span>
          <span className="number">
            {won(child.monthly_limit_krw)}
            {child.monthly_limit_krw !== null && <small className="muted"> {Math.round(share(child.monthly_limit_krw))}%</small>}
          </span>
        </button>
      ))}
      {o.unallocated_krw !== null && (
        <div className="share rest">
          <span>{o.unallocated_krw < 0 ? '넘게 나눠 준 금액' : '안 나눠 준 금액'}</span>
          <span className="track">{o.unallocated_krw > 0 && <span style={{ width: `${share(o.unallocated_krw)}%` }} />}</span>
          <span className={`number ${o.unallocated_krw < 0 ? 'over' : ''}`}>
            {won(Math.abs(o.unallocated_krw))}
            {o.unallocated_krw >= 0 && <small className="muted"> {Math.round(share(o.unallocated_krw))}%</small>}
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
    <section className="card">
      <div className="card-head">
        <div>
          <h2>
            {isAdmin ? '직원별 한도' : `${o.name} 직원별 한도`} <span className="count">{users.length}명</span>
          </h2>
          {!isAdmin && <p className="muted small">팀 월 한도 {won(o.monthly_limit_krw)}</p>}
        </div>
      </div>
      <div className="default-limit">
        <div>
          <span className="label">기본 한도</span>
          <b>{won(o.member_default_krw)}</b>
          <span className="muted small">개인 한도가 없는 직원에게 적용돼요</span>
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
                  title: `${user.name} 개인 한도 지우기`,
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
      <span className="avatar" aria-hidden>
        {user.name[0]}
      </span>
      <div className="who">
        <b>{user.name}</b>
        <span className="muted small">
          {user.source === 'user' ? '개인 한도' : user.source === 'member_default' ? '기본 한도' : '한도 없음'}
        </span>
      </div>
      <div className="use">
        <span className="row">
          <span>
            <b>{won(user.used_krw)}</b>
            {user.monthly_limit_krw !== null && <span className="muted"> / {won(user.monthly_limit_krw)}</span>}
          </span>
          {user.limit_step > 0 ? <Status step={user.limit_step} /> : user.usage_percent !== null && <span className="muted small">{user.usage_percent}%</span>}
        </span>
        <Meter percent={user.usage_percent} step={user.limit_step} label={`${user.name} 한도 사용률`} />
      </div>
      <div className="tools">
        {isSelf ? (
          <span className="muted small">본인 한도는 못 바꿔요</span>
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
