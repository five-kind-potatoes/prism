import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { type Alias, consoleApi, type EmployeeUsage, type Service, type Team, type TeamUsage } from './consoleApi'
import { dollars, monthLabel, shortNumber, timeLabel } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can, isAdmin } from './login'
import { Meter, Status, stepOf } from './Meter'
import { inTree } from './orgTree'
import { Rows } from './Rows'

export const BUDGET_PAGE = '예산/예산 배분'

export const ON_LIMIT: Record<Team['on_limit'], [label: string, note: string]> = {
  block: ['차단', '예산을 다 쓰면 다음 달까지 요청을 거절해요.'],
  downgrade: ['저비용 모델로 전환', '예산의 80%부터 저비용 모델이 답하고, 다 쓰면 요청을 거절해요.'],
  notify: ['알림만', '예산을 다 써도 요청을 막지 않아요. 비용이 예산을 넘을 수 있어요.'],
}

/** 예산이 0이면 비율이 없다. 다 쓴 것으로 본다 */
export const percentOf = ({ used_percent }: TeamUsage) => used_percent ?? 100
/** 예산에 가까운 팀부터 */
export const byPercent = (usage: TeamUsage[]) => [...usage].sort((a, b) => percentOf(b) - percentOf(a) || Number(b.used_usd) - Number(a.used_usd))

const load = async () => {
  const [teams, usage, services, employees, aliases, alerts] = await Promise.all([consoleApi.teams(), consoleApi.usage(), consoleApi.services(), consoleApi.employeeLimits(), consoleApi.aliases(), consoleApi.budgetAlerts()])
  const rows = byPercent(usage).flatMap((u) => {
    const team = teams.find(({ id }) => id === u.team_id) // 두 응답 사이에 등록된 팀은 다음에 읽을 때 나온다
    return team ? [{ team, usage: u }] : []
  })
  rows.sort((a, b) => Number(b.usage.below > 0) - Number(a.usage.below > 0)) // 회사와 본부를 먼저 보여준다
  return { rows, services: byLimit(services), employees: byLimit(employees), aliases, alerts }
}

type Limited = Pick<Service, 'name' | 'monthly_limit_usd' | 'used_usd' | 'used_percent'> | EmployeeUsage
/** 실제로 적용되는 한도. 직원은 따로 정하지 않았으면 팀의 기본 한도다 */
const limitOf = (item: Limited) => ('limit_usd' in item ? item.limit_usd : item.monthly_limit_usd)
/** 한도가 0이면 비율이 없다. 다 쓴 것으로 본다. 한도가 없으면 null이다 */
const limitPercent = (item: Limited) => (limitOf(item) === null ? null : (item.used_percent ?? 100))
/** 한도에 가까운 것부터. 한도가 없으면 많이 쓴 것부터 뒤에 둔다 */
const byLimit = <T extends Limited>(items: T[]) => [...items].sort((a, b) => (limitPercent(b) ?? -1) - (limitPercent(a) ?? -1) || Number(b.used_usd) - Number(a.used_usd))

/** 더 쓸 수 있는 금액과, 그 금액을 정하는 예산이나 한도의 이름. 아무것도 막지 않으면 null이다 */
type Left = { usd: number; by: string } | null
/** 하나라도 다 쓰면 막히므로 적게 남은 쪽이 적용된다 */
const tighter = (own: Left, above: Left): Left => (own && above ? (above.usd < own.usd ? above : own) : (own ?? above))
const orgLeft = (u: TeamUsage): Left => (u.org_left_usd === null ? null : { usd: Number(u.org_left_usd), by: `${u.org_left_by} 전체 예산` })
/** ‘알림만’인 팀의 예산은 막지 않는다 */
const teamLeft = ({ team, usage }: Row): Left => (team.on_limit === 'notify' ? null : { usd: Number(usage.monthly_budget_usd) - Number(usage.used_usd), by: `${team.name} 예산` })
const limitLeft = (item: Limited): Left => {
  const limit = limitOf(item)
  return limit === null ? null : { usd: Number(limit) - Number(item.used_usd), by: `${item.name} 한도` }
}
type Row = { team: Team; usage: TeamUsage }

const PAYER: Record<Service['billed_to'], [label: string, note: string]> = {
  owner_team: ['운영하는 팀', '누가 질문해도 이 서비스를 운영하는 팀의 예산에서 나가요.'],
  user_team: ['질문한 직원의 팀', '질문한 직원이 속한 팀의 예산에서 나가고, 직원 한도에도 들어가요. 사번이 없거나 직원 명단에 없는 사람의 요청은 거절해요.'],
}
/** 직원용 키를 모아 둔 서비스. 서버의 app/teams.py와 같다. 항상 키 주인의 팀이 비용을 낸다 */
const EMPLOYEE_SERVICE = '직원용 키'

/** 예산과 한도를 조직도 모양으로 보여준다. 위에 있는 것이 아래를 모두 막는다. 바꾸면 다음 요청부터 바로 적용된다 */
export function BudgetPage() {
  const loaded = useLoad(load)
  const { data } = loaded
  const [dialog, setDialog] = useState<ReactNode>(null)
  if (!data) return <Waiting {...loaded} />
  const { rows, services, employees, alerts } = data
  const close = () => {
    setDialog(null)
    loaded.retry()
  }
  const sum = (of: (u: TeamUsage) => string) => rows.reduce((total, { usage }) => total + Number(of(usage)), 0)
  const [used, budget] = [sum((u) => u.used_usd), sum((u) => u.monthly_budget_usd)]
  const isShared = (s: Service) => s.billed_to === 'user_team' || s.name === EMPLOYEE_SERVICE
  const shared = services.filter(isShared)

  const serviceRow = (s: Service, depth: number, above: Left) => (
    <LimitRow
      key={`service-${s.id}`}
      item={s}
      kind="서비스"
      depth={depth}
      note={isShared(s) ? `운영하는 팀: ${s.team}` : undefined}
      freeText={isShared(s) ? '질문한 직원과 그 팀에 따라 달라요' : undefined}
      label={`${s.team} ${s.name}`}
      above={above}
      onEdit={can('budget.edit', s.team_id) ? () => setDialog(<ServiceLimitDialog service={s} above={above} onClose={close} />) : undefined}
    />
  )
  const employeeRow = (e: EmployeeUsage, depth: number, above: Left) => (
    <LimitRow
      key={e.id}
      item={e}
      kind="직원"
      depth={depth}
      note={`${e.employee_no}${e.monthly_limit_usd === null && e.limit_usd !== null ? ' · 팀원 기본 한도' : ''}`}
      label={`${e.name} ${e.employee_no}`}
      above={above}
      onEdit={
        can('budget.edit', e.team_id)
          ? () =>
              setDialog(
                <LimitForm
                  title={`${e.name} 한도`}
                  first={e.monthly_limit_usd}
                  empty={e.monthly_limit_usd === null && e.limit_usd !== null ? `팀 기본 한도 ${dollars(e.limit_usd)}` : '따로 정하지 않음'}
                  hint={`비워 두면 ${e.team}의 팀원 기본 한도를 써요. 이번 달에 이미 ${dollars(e.used_usd)}를 썼어요.`}
                  note="저장하면 다음 요청부터 바로 적용돼요. 한도를 다 쓰면 다음 달까지 이 직원의 요청만 거절해요."
                  above={above}
                  onSave={(limit) => consoleApi.setEmployeeLimit(e, limit)}
                  onClose={close}
                />,
              )
          : undefined
      }
    />
  )

  const teamRows = (row: Row, treeDepth: number) => {
    const { team: t, usage: u } = row
    // 아래 조직이 있거나 조직 전체 예산을 정한 곳은 합계를 먼저 보여주고, 직접 내는 비용은 그 아래에 둔다
    const isOrg = u.below > 0 || u.org_budget_usd !== null
    const depth = treeDepth + (isOrg ? 1 : 0)
    const own = services.filter((s) => s.team_id === t.id && !isShared(s))
    const people = employees.filter((e) => e.team_id === t.id)
    const above = orgLeft(u)
    const left = tighter(teamLeft(row), above)
    const step = stepOf(percentOf(u))
    // 합계만 보려고 만든 본부와 회사는 직접 쓰는 돈이 없어 줄을 만들지 않는다
    const hasOwn = !isOrg || u.below === 0 || own.length > 0 || people.length > 0 || Number(u.used_usd) > 0
    return [
      isOrg && (
        <LimitRow
          key={`org-${t.id}`}
          item={{ name: t.name, monthly_limit_usd: u.org_budget_usd, used_usd: u.org_used_usd, used_percent: u.org_used_percent }}
          kind="조직 전체"
          depth={treeDepth}
          note={u.below > 0 ? `아래 조직 ${u.below}개가 쓴 금액까지 합쳐요` : undefined}
          label={`${t.name} 조직 전체`}
          what="예산"
          left={above}
          isOwnLeft={u.org_left_by_id === t.id}
          onEdit={
            can('budget.total', t.id)
              ? () =>
                  setDialog(
                    <LimitForm
                      title={`${t.name} 조직 전체 예산`}
                      what="월 예산"
                      first={u.org_budget_usd}
                      empty="예산 없음"
                      hint={`비워 두면 팀마다 정한 예산만 확인해요. 아래 조직까지 이번 달에 이미 ${dollars(u.org_used_usd)}를 썼어요.`}
                      note="저장하면 다음 요청부터 바로 적용돼요. 예산을 다 쓰면 다음 달까지 이 조직과 아래 팀의 요청을 모두 거절해요."
                      above={u.org_left_by_id === t.id ? null : above}
                      onSave={(amount) => consoleApi.setOrgBudget(t.id, amount)}
                      onClose={close}
                    />,
                  )
              : undefined
          }
        />
      ),
      hasOwn && (
        <TreeRow
          key={`team-${t.id}`}
          depth={depth}
          name={isOrg ? `${t.name}이 직접 내는 비용` : t.name}
          kind="팀"
          step={step}
          note={`${ON_LIMIT[t.on_limit][0]}${t.on_limit === 'downgrade' ? ` (${t.low_cost_alias})` : ''} · 분당 ${t.requests_per_minute.toLocaleString('ko-KR')}회, ${shortNumber(t.tokens_per_minute)} 토큰`}
          used={u.used_usd}
          limit={t.monthly_budget_usd}
          percent={percentOf(u)}
          percentText={u.used_percent === null ? '예산 $0' : `${u.used_percent}%`}
          meterLabel={`${t.name} 예산 사용률`}
          left={left}
          isOwnLeft={left !== above}
          editLabel={`${t.name} 예산 변경`}
          onEdit={can('budget.total', t.id) ? () => setDialog(<TeamLimitDialog team={t} aliases={data.aliases} above={above} onClose={close} />) : undefined}
        />
      ),
      ...own.map((s) => serviceRow(s, depth + 1, left)),
      hasOwn && (people.length > 0 || t.default_user_limit_usd !== null) && (
        <Employees
          key={`people-${t.id}`}
          team={t}
          people={people}
          blocked={people.filter((e) => (tighter(limitLeft(e), left)?.usd ?? 1) <= 0).length}
          depth={depth + 1}
          onEditDefault={
            can('budget.edit', t.id)
              ? () =>
                  setDialog(
                    <LimitForm
                      title={`${t.name} 팀원 기본 한도`}
                      first={t.default_user_limit_usd}
                      empty="한도 없음"
                      hint="팀원 한 명이 한 달에 쓸 수 있는 금액이에요. 비워 두면 한도가 없어요."
                      note="한도를 따로 정한 직원에게는 적용하지 않아요. 저장하면 다음 요청부터 바로 적용돼요."
                      above={left}
                      onSave={(limit) => consoleApi.setDefaultLimit(t.id, limit)}
                      onClose={close}
                    />,
                  )
              : undefined
          }
        >
          {(e) => employeeRow(e, depth + 2, left)}
        </Employees>
      ),
    ]
  }

  return (
    <>
      {loaded.error && <Waiting {...loaded} />}
      <dl className="card summary">
        <div>
          <dt>이번 달 예산에서 쓴 금액</dt>
          <dd>{dollars(used)}</dd>
          <dd className="note">공급사가 알려준 실제 비용 {dollars(sum((u) => u.cost_usd))}</dd>
        </div>
        <div>
          <dt>팀 예산 합계</dt>
          <dd>{dollars(budget)}</dd>
          <dd className="note">{rows.length}개 팀</dd>
        </div>
        <div>
          <dt>예산의 80% 이상 쓴 팀</dt>
          <dd>{rows.filter(({ usage }) => percentOf(usage) >= 80).length}곳</dd>
        </div>
      </dl>
      <section className="card">
        <h2>
          예산과 한도 <span className="muted">{rows[0] && monthLabel(rows[0].usage.month)}</span>
        </h2>
        <p className="muted">
          안쪽으로 들어간 줄은 자기 한도가 남아도, 그 줄을 묶는 팀이나 조직의 예산을 다 쓰면 막혀요. <b>‘때문’</b>이라고 적힌 예산을 올리면 더 쓸 수 있어요.
        </p>
        {!isAdmin() && <p className="muted">맡은 조직에 내려온 예산은 전체 관리자나 위 조직의 예산 관리자가 바꿔요. 그 안의 아래 조직, 서비스, 직원 한도는 직접 바꿀 수 있어요.</p>}
        <p className="small muted">매달 1일 0시에 새로 시작해요. 아직 답변 중인 요청은 들어 있지 않아요.</p>
        {rows.length === 0 && <p className="muted home-empty">등록된 팀이 없어요.</p>}
        {rows.length > 0 && <TreeHead />}
        <ul className="rows budget-tree">{inTree(rows.map((row) => ({ ...row, id: row.team.id, name: row.team.name, parent_id: row.team.parent_id }))).flatMap(({ team: row, depth }) => teamRows(row, depth))}</ul>
      </section>
      {shared.length > 0 && (
        <section className="card budget-alerts">
          <h2>
            여러 팀이 비용을 내는 서비스 <span className="muted">{monthLabel(rows[0]?.usage.month ?? '')}</span>
          </h2>
          <p className="muted">질문한 직원의 팀이 비용을 내서 한 팀 아래에 둘 수 없어요. 여기의 한도가 남아도 질문한 직원의 한도나 그 팀의 예산을 다 쓰면 막혀요.</p>
          <TreeHead />
          <Rows items={shared} unit="개">
            {(s) => serviceRow(s, 0, null)}
          </Rows>
        </section>
      )}
      <section className="card budget-alerts">
        <h2>예산 알림</h2>
        <p className="muted">팀 예산의 80%를 넘으면 남겨요. 같은 달에 같은 예산으로는 한 번만 남겨요.</p>
        {alerts.length === 0 && <p className="muted home-empty">알림이 없어요.</p>}
        <Rows items={alerts} unit="건">
          {(a) => (
            <li key={`${a.team}|${a.created_at}`} className="row provider-row">
              <span>
                {a.team}
                <span className="small muted policy-note">
                  예산 {dollars(a.budget_usd)} 가운데 {dollars(a.used_usd)} 사용
                </span>
              </span>
              <span className="small muted">{timeLabel(a.created_at)}</span>
            </li>
          )}
        </Rows>
      </section>
      {dialog}
    </>
  )
}

const TreeHead = () => (
  <div className="budget-line budget-head small muted" aria-hidden>
    <span>이름</span>
    <span>쓴 금액 / 정한 금액</span>
    <span>더 쓸 수 있는 금액</span>
  </div>
)

type TreeRowProps = {
  depth: number
  name: string
  kind: string
  step: ReturnType<typeof stepOf>
  note?: string
  used: string
  limit: string | null
  percent: number | null
  percentText: string
  meterLabel: string
  left: Left
  /** 더 쓸 수 있는 금액을 이 줄의 예산이나 한도가 정하는지. 아니면 무엇 때문인지 적는다 */
  isOwnLeft: boolean
  /** 이 줄과 위에서 막는 것이 없을 때 적는 말 */
  freeText?: string
  editLabel: string
  onEdit?: () => void
}
/** 예산이나 한도 한 줄. 조직, 팀, 서비스, 직원이 함께 쓴다 */
function TreeRow({ depth, name, kind, step, note, used, limit, percent, percentText, meterLabel, left, isOwnLeft, freeText = '제한 없음', editLabel, onEdit }: TreeRowProps) {
  return (
    <li className="budget-line">
      <span style={{ paddingLeft: depth * 20 }}>
        <b>{name}</b> <span className="tag">{kind}</span> <Status step={step} />
        {note && <span className="small muted policy-note">{note}</span>}
      </span>
      <span>
        <span className="row small">
          <span>
            {dollars(used)} {limit !== null && <span className="muted">/ {dollars(limit)}</span>}
          </span>
          <span className={step ? `step-text-${step}` : 'muted'}>{percentText}</span>
        </span>
        <Meter percent={percent} step={step} label={meterLabel} />
      </span>
      <span className="budget-left">
        <span className="hidden-text">더 쓸 수 있는 금액 </span>
        {left === null ? <span className="muted">{freeText}</span> : left.usd <= 0 ? <b className="over">막힘</b> : <b>{dollars(left.usd)}</b>}
        {left && !isOwnLeft && <span className={`small ${limit === null && left.usd > 0 ? 'muted' : 'budget-reason'}`}>{left.usd <= 0 ? `${left.by}을 다 썼어요` : `${left.by} 때문`}</span>}
      </span>
      {onEdit && (
        <button aria-label={editLabel} onClick={onEdit}>
          변경
        </button>
      )}
    </li>
  )
}

type LimitRowProps = { item: Limited; kind: string; depth: number; note?: string; label: string; freeText?: string; what?: '한도' | '예산'; onEdit?: () => void } & ({ above: Left } | { left: Left; isOwnLeft: boolean })
/** 비워 둘 수 있는 한도 한 줄. 조직 전체는 위 조직까지 계산한 값을 서버가 보내므로 left를 그대로 준다 */
function LimitRow({ item, kind, depth, note, label, freeText, what = '한도', onEdit, ...rest }: LimitRowProps) {
  const percent = limitPercent(item)
  const left = 'left' in rest ? rest.left : tighter(limitLeft(item), rest.above)
  return (
    <TreeRow
      depth={depth}
      name={item.name}
      kind={kind}
      step={stepOf(percent ?? 0)}
      note={note}
      used={item.used_usd}
      limit={limitOf(item)}
      percent={percent}
      percentText={percent === null ? `${what} 없음` : item.used_percent === null ? `${what} $0` : `${percent}%`}
      meterLabel={`${label} ${what} 사용률`}
      left={left}
      isOwnLeft={'left' in rest ? rest.isOwnLeft : left !== rest.above}
      freeText={freeText}
      editLabel={`${label} ${what} 변경`}
      onEdit={onEdit}
    />
  )
}

/** 팀의 직원은 많을 수 있어 접어 두고, 누르면 편다 */
function Employees({ team, people, blocked, depth, onEditDefault, children }: { team: Team; people: EmployeeUsage[]; blocked: number; depth: number; onEditDefault?: () => void; children: (e: EmployeeUsage) => ReactNode }) {
  const [isOpen, setIsOpen] = useState(false)
  return (
    <li>
      <div className="budget-people" style={{ paddingLeft: depth * 20 }}>
        <button aria-expanded={isOpen} aria-label={`${team.name} 직원 ${people.length}명`} onClick={() => setIsOpen(!isOpen)}>
          직원 {people.length}명 {isOpen ? '접기' : '보기'}
        </button>
        {blocked > 0 && <span className="small over">{blocked}명 막힘</span>}
        <span className="small muted">팀원 기본 한도 {team.default_user_limit_usd === null ? '없음' : dollars(team.default_user_limit_usd)}</span>
        {onEditDefault && (
          <button aria-label={`${team.name} 팀원 기본 한도 변경`} onClick={onEditDefault}>
            기본 한도 변경
          </button>
        )}
      </div>
      {isOpen && (
        <>
          <p className="small muted" style={{ paddingLeft: depth * 20 }}>
            직원 한도는 ‘질문한 직원의 팀’이 비용을 내는 서비스와 직원용 키로 쓴 금액만 세요.
          </p>
          <Rows items={people} unit="명">
            {children}
          </Rows>
        </>
      )}
    </li>
  )
}

/** 위에 있는 예산이 얼마나 남았는지. 이 금액만 올려서는 더 쓸 수 없다는 것을 정하기 전에 알려준다 */
const AboveNote = ({ above }: { above: Left }) =>
  above && (
    <p className="notice small budget-above">
      {above.usd > 0 ? `위에 있는 ${above.by}이 ${dollars(above.usd)} 남았어요. 여기서 더 크게 정해도 그만큼만 더 쓸 수 있어요.` : `위에 있는 ${above.by}을 이미 다 썼어요. 그 예산을 올려야 다시 쓸 수 있어요.`}
    </p>
  )

const BUDGET_PATTERN = /^\d{1,7}(\.\d{1,6})?$/

function ServiceLimitDialog({ service, above, onClose }: { service: Service; above: Left; onClose: () => void }) {
  const [billedTo, setBilledTo] = useState(service.billed_to)
  return (
    <LimitForm
      title={`${service.name} 한도`}
      first={service.monthly_limit_usd}
      empty="한도 없음"
      hint={`비워 두면 팀 예산만 확인해요. 이번 달에 이미 ${dollars(service.used_usd)}를 썼어요.`}
      note="저장하면 다음 요청부터 바로 적용돼요. 한도를 다 쓰면 다음 달까지 이 서비스의 요청만 거절해요."
      above={above}
      onSave={async (limit) => {
        if (billedTo !== service.billed_to) await consoleApi.setBilling(service, billedTo)
        await consoleApi.setServiceLimit(service, limit)
      }}
      onClose={onClose}
    >
      {isAdmin() && service.name !== EMPLOYEE_SERVICE && (
        <label>
          비용을 낼 팀
          <select value={billedTo} onChange={(event) => setBilledTo(event.target.value as Service['billed_to'])}>
            {Object.entries(PAYER).map(([value, [label]]) => (
              <option key={value} value={value}>
                {value === 'owner_team' ? `${label} (${service.team})` : label}
              </option>
            ))}
          </select>
          <span className="small muted">{PAYER[billedTo][1]}</span>
        </label>
      )}
    </LimitForm>
  )
}

/** 월 한도 하나를 정하는 창. 비워 두면 null을 보낸다 */
function LimitForm({ title, what = '월 한도', first, empty, hint, note, above, onSave, onClose, children }: { title: string; what?: string; first: string | null; empty: string; hint: string; note: string; above: Left; onSave: (limit: string | null) => Promise<unknown>; onClose: () => void; children?: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [limit, setLimit] = useState(first === null ? '' : String(Number(first)))
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    if (limit && (!BUDGET_PATTERN.test(limit) || Number(limit) > 1_000_000)) return setError('0부터 1,000,000 사이의 달러로 입력해 주세요')
    void send(async () => {
      await onSave(limit || null)
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="amount-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="amount-title">{title}</h2>
        <label>
          {what} (달러)
          <input autoFocus inputMode="decimal" value={limit} placeholder={empty} onChange={(event) => setLimit(event.target.value.trim())} />
          <span className="small muted">{hint}</span>
        </label>
        {children}
        <AboveNote above={above} />
        <p className="small muted">{note}</p>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary" disabled={isSending}>
            저장
          </button>
        </div>
      </form>
    </dialog>
  )
}

function TeamLimitDialog({ team, aliases, above, onClose }: { team: Team; aliases: Alias[]; above: Left; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [budget, setBudget] = useState(String(Number(team.monthly_budget_usd)))
  const [onLimit, setOnLimit] = useState(team.on_limit)
  const [alias, setAlias] = useState(team.low_cost_alias ?? '')
  const [requests, setRequests] = useState(String(team.requests_per_minute))
  const [tokens, setTokens] = useState(String(team.tokens_per_minute))
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    if (!BUDGET_PATTERN.test(budget) || Number(budget) > 1_000_000) return setError('월 예산은 0부터 1,000,000 사이의 달러로 입력해 주세요')
    if (onLimit === 'downgrade' && !alias) return setError('전환할 저비용 모델 별칭을 골라 주세요')
    if (![requests, tokens].every((n) => /^[1-9]\d{0,9}$/.test(n) && Number(n) < 2 ** 31)) return setError('분당 한도는 1 이상의 정수로 입력해 주세요')
    void send(async () => {
      await consoleApi.setTeamLimits(team.id, {
        monthly_budget_usd: budget,
        on_limit: onLimit,
        ...(onLimit === 'downgrade' && { low_cost_alias: alias }),
        requests_per_minute: Number(requests),
        tokens_per_minute: Number(tokens),
      })
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="limit-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="limit-title">{team.name} 예산과 한도</h2>
        <label>
          월 예산 (달러)
          <input autoFocus inputMode="decimal" value={budget} onChange={(event) => setBudget(event.target.value.trim())} />
        </label>
        <label>
          예산을 다 쓰면
          <select value={onLimit} onChange={(event) => setOnLimit(event.target.value as Team['on_limit'])}>
            {Object.entries(ON_LIMIT).map(([value, [label]]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <span className="small muted">{ON_LIMIT[onLimit][1]}</span>
        </label>
        {onLimit === 'downgrade' && (
          <label>
            저비용 모델 별칭
            <select value={alias} onChange={(event) => setAlias(event.target.value)}>
              <option value="">선택</option>
              {aliases.map((a) => (
                <option key={a.alias} value={a.alias}>
                  {a.alias} ({a.model})
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="policy-pair">
          <label>
            분당 요청 수
            <input inputMode="numeric" value={requests} onChange={(event) => setRequests(event.target.value.trim())} />
          </label>
          <label>
            분당 토큰 수
            <input inputMode="numeric" value={tokens} onChange={(event) => setTokens(event.target.value.trim())} />
          </label>
        </div>
        <AboveNote above={above} />
        <p className="small muted">분당 한도는 팀의 모든 서비스가 함께 써요. 저장하면 다음 요청부터 바로 적용돼요.</p>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary" disabled={isSending}>
            저장
          </button>
        </div>
      </form>
    </dialog>
  )
}
