import { Lock } from 'lucide-react'
import type { ReactNode } from 'react'
import { BudgetMoveDialog } from './BudgetMove'
import { LimitForm, ON_LIMIT, ServiceLimitDialog, TeamLimitDialog } from './BudgetDialogs'
import { SavingDialog, savingNote } from './SavingDialog'
import { EMPLOYEE_SERVICE, handedOut, isShared, type Left, leftText, type Limited, limitLeft, limitOf, limitPercent, type Org, percentOf, suggestLimit, tighter } from './budgetMath'
import { type Alias, consoleApi, type EmployeeUsage } from './consoleApi'
import { dollars, dayLabel } from './format'
import { can, isAdmin } from './login'
import { PolicyLock } from './PolicyLock'
import { Meter, Status, stepOf } from './Meter'
import { Rows } from './Rows'

type Props = { org: Org; orgs: Org[]; aliases: Alias[]; open: (dialog: ReactNode) => void; close: () => void }

/** 고른 조직의 예산과 그 안의 서비스, 직원 한도. 바꾸는 단추는 모두 여기에 있다 */
export function BudgetDetail({ org, orgs, aliases, open, close }: Props) {
  const { team, usage: u, services, people, above, ownLeft } = org
  const line: string[] = []
  for (let up = orgs.find(({ id }) => id === org.parent_id); up && line.length < 20; up = orgs.find(({ id }) => id === up!.parent_id)) line.unshift(up.name)
  const [canTotal, canEdit] = [can('budget.total', org.id), can('budget.edit', org.id)]
  const given = handedOut(org, orgs)
  const synced = team.budget_synced_at
  const isLocked = team.is_budget_locked
  const direct = org.hasOwn ? Number(u.monthly_budget_usd) : 0
  const over = u.org_budget_usd === null ? 0 : given - Number(u.org_budget_usd)
  const blocked = people.filter((e) => (tighter(limitLeft(e), ownLeft)?.usd ?? 1) <= 0).length

  const editOrg = () =>
    open(
      <LimitForm
        title={`${org.name} 조직 전체 예산`}
        what="월 예산"
        first={u.org_budget_usd}
        empty="예산 없음"
        hint={`비워 두면 팀마다 정한 예산만 확인해요. 아래 조직까지 이번 달에 이미 ${dollars(u.org_used_usd)}를 썼어요.`}
        note="저장하면 다음 요청부터 바로 적용돼요. 예산을 다 쓰면 다음 달까지 이 조직과 아래 팀의 요청을 모두 거절해요."
        above={u.org_left_by_id === org.id ? null : above}
        needsReason={synced !== null}
        onSave={(amount, reason) => consoleApi.setOrgBudget(org.id, amount, reason)}
        onClose={close}
      />,
    )
  const editDefault = () =>
    open(
      <LimitForm
        title={`${org.name} 팀원 기본 한도`}
        first={team.default_user_limit_usd}
        empty="한도 없음"
        hint="팀원 한 명이 한 달에 쓸 수 있는 금액이에요. 비워 두면 한도가 없어요."
        note="한도를 따로 정한 직원에게는 적용하지 않아요. 직원용 키와, 질문한 직원의 팀이 비용을 내는 서비스로 쓴 금액만 세요."
        suggest={suggestLimit(org) ?? undefined}
        above={ownLeft}
        onSave={(limit) => consoleApi.setDefaultLimit(org.id, limit)}
        onClose={close}
      />,
    )
  const editEmployee = (e: EmployeeUsage) =>
    open(
      <LimitForm
        title={`${e.name} 한도`}
        first={e.monthly_limit_usd}
        empty={e.monthly_limit_usd === null && e.limit_usd !== null ? `팀 기본 한도 ${dollars(e.limit_usd)}` : '따로 정하지 않음'}
        hint={`비워 두면 ${e.team}의 팀원 기본 한도를 써요. 이번 달에 이미 ${dollars(e.used_usd)}를 썼어요.`}
        note="저장하면 다음 요청부터 바로 적용돼요. 한도를 다 쓰면 다음 달까지 이 직원의 요청만 거절해요."
        above={ownLeft}
        onSave={(limit) => consoleApi.setEmployeeLimit(e, limit)}
        onClose={close}
      />,
    )

  return (
    <section className="card budget-detail" aria-labelledby="budget-org">
      {line.length > 0 && <p className="small muted">{line.join(' › ')}</p>}
      <h2 id="budget-org">{org.name}</h2>
      {team.closed_at && <p className="notice warn small">인사 시스템의 조직도에서 없어진 조직이에요. 예산 파일을 다시 올리면 이 예산은 0이 돼요.</p>}
      {synced && (
        <p className="small muted budget-lock">
          <Lock size={14} aria-hidden /> 재무 시스템에서 받은 예산 · {dayLabel(synced)}
        </p>
      )}
      {isLocked && (
        <p className="small muted budget-lock">
          {!synced && <Lock size={14} aria-hidden />} 예산 금액: <PolicyLock kind="budget" />
        </p>
      )}
      {org.isOrg && (
        <section>
          <Head title="조직 전체 예산" label={`${org.name} 조직 전체 예산 변경`} onEdit={canTotal && !isLocked ? editOrg : undefined} />
          <Amount label={`${org.name} 조직 전체 예산 사용률`} used={u.org_used_usd} budget={u.org_budget_usd} percent={u.org_budget_usd === null ? null : (u.org_used_percent ?? 100)} left={above} isOwnLeft={u.org_left_by_id === org.id} />
          {u.below > 0 && (
            <dl className="budget-shares small">
              <Share name={`아래 조직 ${u.below}개에 준 예산`} usd={given - direct} />
              {org.hasOwn && <Share name="직속 예산" usd={direct} />}
              {u.org_budget_usd !== null && over <= 0 && !(synced && over === 0) && <Share name="아직 안 나눠 준 예산" usd={Math.max(0, -over)} />}
            </dl>
          )}
          {over > 0 && (
            <p className="notice warn small">
              조직 전체 예산보다 {dollars(over)} 많이 나눠 줬어요. 팀 예산이 남아도 {org.name} 전체 예산을 다 쓰면 막혀요.
            </p>
          )}
        </section>
      )}
      {org.hasOwn && (
        <section>
          <Head title={u.below > 0 ? '직속 예산' : '팀 예산'} label={`${org.name} ${isLocked ? '설정' : '예산'} 변경`} action={isLocked ? '설정 변경' : '변경'} onEdit={canTotal ? () => open(<TeamLimitDialog team={team} aliases={aliases} above={above} onClose={close} />) : undefined}>
            {canTotal && team.is_budget_movable && <button onClick={() => open(<BudgetMoveDialog org={org} orgs={orgs} onClose={close} />)}>예산 이동</button>}
          </Head>
          {u.below > 0 && <p className="small muted budget-about">아래 팀이 아니라 {org.name}에 바로 속한 직원과 서비스가 써요.{synced && ' 조직 전체 예산에서 아래 조직의 예산을 뺀 나머지예요.'}</p>}
          <Amount label={`${org.name} 예산 사용률`} used={u.used_usd} budget={u.monthly_budget_usd} percent={percentOf(u)} left={ownLeft} isOwnLeft={ownLeft !== above} />
          <p className="row small budget-given">
            <span className="muted">예산을 다 쓰면</span>
            <span>
              {ON_LIMIT[team.on_limit][0]}
              {team.on_limit === 'downgrade' && ` (${team.low_cost_alias})`}
            </span>
          </p>
        </section>
      )}
      {!canTotal && !isLocked && <p className="small muted">이 조직의 예산은 위 조직을 맡은 사람이나 전체 관리자가 정해요.</p>}
      {services.length > 0 && (
        <section>
          <h3>
            서비스 <span className="muted">{services.length}</span>
          </h3>
          <Rows items={services} unit="개">
            {(s) => (
              <Item
                key={s.id}
                item={s}
                above={isShared(s) ? null : ownLeft}
                note={[s.name === EMPLOYEE_SERVICE ? '직원마다 자기 한도에서 써요' : isShared(s) ? '질문한 직원의 팀이 비용을 내요' : '', savingNote(s)].filter(Boolean).join(' · ') || undefined}
                onSaving={isAdmin() ? () => open(<SavingDialog service={s} onClose={close} />) : undefined}
                onEdit={canEdit ? () => open(<ServiceLimitDialog service={s} above={isShared(s) ? null : ownLeft} onClose={close} />) : undefined}
              />
            )}
          </Rows>
        </section>
      )}
      {org.hasOwn && (
        <section>
          <Head
            title={
              <>
                직원 <span className="muted">{people.length}</span>
                {blocked > 0 && <span className="small over"> {blocked}명 막힘</span>}
              </>
            }
            label={`${org.name} 팀원 기본 한도 변경`}
            action="기본 한도 변경"
            onEdit={canEdit ? editDefault : undefined}
          />
          <p className="row small budget-given">
            <span className="muted">한 사람의 기본 한도</span>
            <span>{team.default_user_limit_usd === null ? '없음' : dollars(team.default_user_limit_usd)}</span>
          </p>
          <Rows items={people} unit="명">
            {(e) => <Item key={e.id} item={e} above={ownLeft} note={`${e.employee_no}${e.monthly_limit_usd !== null ? ' · 따로 정한 한도' : ''}`} onEdit={canEdit ? () => editEmployee(e) : undefined} />}
          </Rows>
        </section>
      )}
      {org.isOrg && !org.hasOwn && <p className="small muted">직접 쓰는 직원이나 서비스가 없어요. 아래 조직이 쓴 금액만 합쳐요.</p>}
    </section>
  )
}

const Head = ({ title, label, action = '변경', onEdit, children }: { title: ReactNode; label: string; action?: string; onEdit?: () => void; children?: ReactNode }) => (
  <div className="row budget-section">
    <h3>{title}</h3>
    <span className="account-buttons">
      {children}
      {onEdit && (
        <button aria-label={label} onClick={onEdit}>
          {action}
        </button>
      )}
    </span>
  </div>
)

const Share = ({ name, usd }: { name: string; usd: number }) => (
  <div className="row">
    <dt className="muted">{name}</dt>
    <dd>{dollars(usd)}</dd>
  </div>
)

/** 예산 하나의 쓴 금액과 남은 금액. 남은 금액을 다른 예산이 정하면 그 이름을 적는다 */
function Amount({ label, used, budget, percent, left, isOwnLeft }: { label: string; used: string; budget: string | null; percent: number | null; left: Left; isOwnLeft: boolean }) {
  const step = stepOf(percent ?? 0)
  return (
    <>
      <p className="row">
        <span>
          <b className="budget-used">{dollars(used)}</b> <span className="muted">/ {budget === null ? '안 정함' : dollars(budget)}</span>
        </span>
        <span>
          <Status step={step} /> {percent !== null && <span className="muted">{percent}%</span>}
        </span>
      </p>
      <Meter percent={percent} step={step} label={label} />
      <p className="row small budget-given">
        <span className="muted">남은 금액</span>
        <span>
          <b className={left && left.usd <= 0 ? 'over' : undefined}>{leftText(left)}</b>
          {left && !isOwnLeft && <span className="budget-reason"> ({left.by} 때문)</span>}
        </span>
      </p>
    </>
  )
}

/** 서비스나 직원 한 줄 */
function Item({ item, above, note, onEdit, onSaving }: { item: Limited; above: Left; note?: string; onEdit?: () => void; onSaving?: () => void }) {
  const limit = limitOf(item)
  const percent = limitPercent(item)
  const step = stepOf(percent ?? 0)
  const left = tighter(limitLeft(item), above)
  return (
    <li className="budget-item">
      <span>
        {item.name} <Status step={step} />
        {note && <span className="small muted policy-note">{note}</span>}
        {left && left.usd <= 0 && <span className="small over policy-note">막힘: {left.by} 소진</span>}
        {onSaving && (
          <button className="link small policy-note saving-link" aria-label={`${item.name} 비용 줄이기`} onClick={onSaving}>
            비용 줄이기
          </button>
        )}
      </span>
      <span className="budget-item-amount">
        {dollars(item.used_usd)}
        <span className="small muted policy-note">{limit === null ? '한도 없음' : `/ ${dollars(limit)}`}</span>
      </span>
      {onEdit && (
        <button aria-label={`${item.name} 한도 변경`} onClick={onEdit}>
          변경
        </button>
      )}
    </li>
  )
}
