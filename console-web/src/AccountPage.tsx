import { Plus, Upload } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { type Account, type AdminAction, consoleApi, type Grant, type Permission, type Place, type Position, type PositionGrant, type Role, type Team } from './consoleApi'
import { addDays, dayLabel, exactTime, today } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { type Made, NewAccountsDialog, Passwords } from './NewAccountsDialog'
import { inTree } from './orgTree'
import { RosterDialog } from './RosterDialog'

export const ACCOUNT_PAGE = '조직/사용자관리'
export const PERMISSION_PAGE = '조직/권한관리'
export const ACTION_PAGE = '감사/작업 기록'

/** 나눠 줄 수 있는 권한. 서버(app/auth.py)와 같다. byTeam이면 팀을 골라서 줄 수 있다 */
const PERMISSIONS: { id: Permission; label: string; byTeam?: true; view?: Permission }[] = [
  { id: 'budget.view', label: '예산 조회', byTeam: true },
  { id: 'budget.edit', label: '예산과 한도 변경', byTeam: true, view: 'budget.view' },
  { id: 'key.view', label: 'Prism 키 조회', byTeam: true },
  { id: 'key.edit', label: 'Prism 키 발급, 교체, 폐기', byTeam: true, view: 'key.view' },
  { id: 'record.view', label: 'AI 사용 기록 조회', byTeam: true },
  { id: 'stats.view', label: '통계 조회', byTeam: true },
  { id: 'model.view', label: '모델과 별칭 조회' },
  { id: 'model.edit', label: '모델과 별칭 변경', view: 'model.view' },
  { id: 'provider_key.edit', label: '공급사 키 등록', view: 'model.view' },
  { id: 'team.edit', label: '팀 등록' },
]
const ROLES: Record<Role, string> = { admin: '전체 관리자', employee: '직원' }

const Failure = ({ error }: { error: string }) =>
  error && (
    <p role="alert" className="notice danger">
      {error}
    </p>
  )

const loadAccounts = async () => {
  const [accounts, teams, positions, login] = await Promise.all([consoleApi.accounts(), consoleApi.teams(), consoleApi.positions(), consoleApi.loginSettings()])
  return { accounts, teams, positions, hasPasswords: login.is_password_on, needsEmail: login.issuer !== null && login.match_by === 'email' }
}
type Work = 'move' | 'password'
const NO_TEAM = 'none'
/** 띄어쓰기와 대소문자가 달라도 찾는다. 맥에서 붙여 넣은 한글은 자모가 나뉘어 있어 합친다 */
const plain = (text: string) => text.normalize('NFC').replace(/\s/g, '').toLowerCase()
/** 계정을 중지할 날수. 오늘도 하루로 센다 */
const SUSPEND_DAYS = [3, 7, 30]

/** 챗봇과 콘솔에 로그인하는 계정. 콘솔 권한은 권한관리에서 나눠 준다 */
export function AccountPage({ myNo }: { myNo: string }) {
  const loaded = useLoad(loadAccounts)
  const { data } = loaded
  const [open, setOpen] = useState<{ work: Work; account: Account } | null>(null)
  const [suspending, setSuspending] = useState<Account | null>(null)
  const [isNewOpen, setIsNewOpen] = useState(false)
  const [isRosterOpen, setIsRosterOpen] = useState(false)
  const [query, setQuery] = useState('')
  /** 고른 조직의 번호. 비어 있으면 모두, NO_TEAM이면 팀이 없는 계정 */
  const [teamId, setTeamId] = useState('')
  const { isSending, error, send } = useSend()
  const accounts = data?.accounts ?? []
  const tree = inTree(data?.teams ?? [])
  // 본부를 고르면 아래 팀의 직원도 함께 보여준다
  const inTeam = (id: string): Account[] => {
    if (id === NO_TEAM) return accounts.filter((a) => a.team_id === null)
    const node = tree.find(({ team }) => String(team.id) === id)
    if (!node) return accounts
    const ids = new Set([node.team, ...node.below].map((team) => team.id))
    return accounts.filter((a) => a.team_id !== null && ids.has(a.team_id))
  }
  const word = plain(query)
  const shown = inTeam(teamId).filter((a) => [a.name, a.employee_no, a.email ?? ''].some((value) => plain(value).includes(word)))
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          계정 <span className="muted">{data?.accounts.length}</span>
        </h2>
        <span className="account-buttons">
          <button disabled={!data} onClick={() => setIsRosterOpen(true)}>
            <Upload size={16} aria-hidden /> 명단 올리기
          </button>
          <button className="primary" disabled={!data} onClick={() => setIsNewOpen(true)}>
            <Plus size={16} aria-hidden /> 계정 등록
          </button>
        </span>
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      <Failure error={error} />
      {accounts.length > 0 && (
        <div className="filters account-filters">
          <input type="search" aria-label="직원 검색" placeholder="이름, 사번, 이메일 검색" value={query} onChange={(event) => setQuery(event.target.value)} />
          <select aria-label="팀 선택" value={teamId} onChange={(event) => setTeamId(event.target.value)}>
            <option value="">모든 팀</option>
            {tree.map(({ team, depth }) => (
              <option key={team.id} value={team.id}>
                {'\u3000'.repeat(depth)}
                {team.name} ({inTeam(String(team.id)).length})
              </option>
            ))}
            <option value={NO_TEAM}>팀 없음 ({inTeam(NO_TEAM).length})</option>
          </select>
          <span className="small muted" role="status">
            {shown.length}명
          </span>
          {(query || teamId) && (
            <button className="link small" onClick={() => (setQuery(''), setTeamId(''))}>
              조건 지우기
            </button>
          )}
        </div>
      )}
      {accounts.length > 0 && shown.length === 0 && <p className="muted home-empty">조건에 맞는 직원 없음.</p>}
      {data && shown.length > 0 && (
        <table className="usage-table">
          <thead>
            <tr className="small muted">
              <th>이름</th>
              <th>팀</th>
              <th>직위</th>
              <th>상태</th>
              <th aria-label="관리" />
            </tr>
          </thead>
          <tbody>
            {shown.map((account) => (
              <tr key={account.id}>
                <th scope="row">
                  {account.name}
                  <span className="small muted policy-note">{account.employee_no}
                    {account.login_id && account.login_id !== account.employee_no && ` · 아이디 ${account.login_id}`}
                    {account.email && ` · ${account.email}`}
                    {data.needsEmail && !account.email && !account.is_company_linked && ' · 회사 이메일 없음'}
                  </span>
                </th>
                <td data-label="팀">{account.team ?? '-'}</td>
                <td data-label="직위">{account.role === 'admin' ? ROLES.admin : (account.position ?? '-')}</td>
                <td data-label="상태">
                  {account.is_active ? '사용 중' : <span className="muted">중지</span>}
                  {account.suspended_through && <span className="small muted policy-note">{dayLabel(account.suspended_through)}까지</span>}
                </td>
                <td>
                  <span className="account-buttons">
                    <button aria-label={`${account.name} 정보 변경`} onClick={() => setOpen({ work: 'move', account })}>
                      정보 변경
                    </button>
                    {account.is_company_linked && (
                      <button
                        disabled={isSending}
                        title="현재 로그인 종료"
                        aria-label={`${account.name} 회사 계정 연결 해제`}
                        onClick={() =>
                          void send(async () => {
                            await consoleApi.unlinkCompanyLogin(account.id)
                            loaded.retry()
                          })
                        }
                      >
                        회사 계정 연결 해제
                      </button>
                    )}
                    {(data.hasPasswords || account.role === 'admin') && (
                      <button aria-label={`${account.name} 비밀번호 ${account.login_id ? '재설정' : '발급'}`} onClick={() => setOpen({ work: 'password', account })}>
                        비밀번호 {account.login_id ? '재설정' : '발급'}
                      </button>
                    )}
                    {!account.is_active && (
                      <button disabled={isSending} aria-label={`${account.name} 계정 중지 기간 변경`} onClick={() => setSuspending(account)}>
                        기간 변경
                      </button>
                    )}
                    <button
                      disabled={isSending || account.employee_no === myNo}
                      title={account.employee_no === myNo ? '본인 계정은 중지 불가' : undefined}
                      aria-label={`${account.name} 계정 ${account.is_active ? '중지' : '중지 해제'}`}
                      onClick={() => {
                        if (account.is_active) return setSuspending(account)
                        void send(async () => {
                          await consoleApi.changeAccount(account.id, { is_active: true })
                          loaded.retry()
                        })
                      }}
                    >
                      {account.is_active ? '계정 중지' : '중지 해제'}
                    </button>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {suspending && (
        <SuspendDialog
          account={suspending}
          onClose={() => {
            setSuspending(null)
            loaded.retry()
          }}
        />
      )}
      {isRosterOpen && data && (
        <RosterDialog
          hasPasswords={data.hasPasswords}
          onClose={() => {
            setIsRosterOpen(false)
            loaded.retry()
          }}
        />
      )}
      {isNewOpen && data && (
        <NewAccountsDialog
          teams={data.teams}
          positions={data.positions}
          onClose={() => {
            setIsNewOpen(false)
            loaded.retry()
          }}
        />
      )}
      {open && data && (
        <AccountDialog
          {...open}
          isOwn={open.account.employee_no === myNo}
          teams={data.teams}
          positions={data.positions}
          onClose={() => {
            setOpen(null)
            loaded.retry()
          }}
        />
      )}
    </section>
  )
}

/** 마지막 날이 지나면 저절로 풀린다. 사유는 인사 정보라서 받지 않는다 */
function SuspendDialog({ account, onClose }: { account: Account; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [period, setPeriod] = useState(account.suspended_through ? 'date' : account.is_active ? '7' : 'open')
  const [picked, setPicked] = useState(account.suspended_through ?? '')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const through = period === 'open' ? null : period === 'date' ? picked : addDays(today(), Number(period) - 1)
  function save(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      await consoleApi.changeAccount(account.id, { is_active: false, suspended_through: through })
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="suspend-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="suspend-title">
          {account.name} {account.is_active ? '계정 중지' : '계정 중지 기간 변경'}
        </h2>
        <label>
          기간
          <select value={period} onChange={(event) => setPeriod(event.target.value)}>
            {SUSPEND_DAYS.map((days) => (
              <option key={days} value={days}>
                {days}일
              </option>
            ))}
            <option value="date">종료일 지정</option>
            <option value="open">직접 풀 때까지</option>
          </select>
        </label>
        {period === 'date' && (
          <label>
            종료일
            <input type="date" required min={today()} value={picked} onChange={(event) => setPicked(event.target.value)} />
          </label>
        )}
        <p className="notice warn">
          현재 로그인 즉시 종료.
          {through && ` ${dayLabel(through)}까지 중지, ${dayLabel(addDays(through, 1))}부터 사용 가능.`}
        </p>
        <Failure error={error} />
        <div className="actions">
          <button type="button" disabled={isSending} onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary reject" disabled={isSending}>
            {account.is_active ? '계정 중지' : '저장'}
          </button>
        </div>
      </form>
    </dialog>
  )
}

/** 비밀번호는 서버가 만들어 한 번만 보여준다 */
function AccountDialog({ work, account, teams, positions, isOwn, onClose }: { work: Work; account: Account; teams: Team[]; positions: Position[]; isOwn: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [email, setEmail] = useState(account.email ?? '')
  const { name } = account
  const [place, setPlace] = useState<Place>({ team_id: account.team_id, position_id: account.position_id })
  const [made, setMade] = useState<Made>()
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const close = () => dialog.current?.close()
  function save(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      if (work === 'password') setMade(await consoleApi.resetPassword(account.id))
      else {
        await consoleApi.changeAccount(account.id, { ...(isOwn ? {} : place), email: email.trim() || null })
        close()
      }
    })
  }
  const making = account.login_id ? '재설정' : '발급'
  const title = { move: `${name} 정보 변경`, password: account.login_id ? `${name} 비밀번호 재설정` : `${name} 비밀번호 발급` }[work]
  const losesOwn = account.permissions.length > 0 && place.team_id !== account.team_id
  return (
    <dialog ref={dialog} onClose={onClose} onKeyDown={(event) => (made || isSending) && event.key === 'Escape' && event.preventDefault()} aria-labelledby={made ? 'accounts-title' : 'account-title'}>
      {made ? (
        <Passwords title={title.replace(/(재설정|발급)$/, '$1 완료')} made={[made]} onClose={close} />
      ) : (
        <form onSubmit={save} onChange={() => setError('')}>
          <h2 id="account-title">{title}</h2>
          {work === 'password' && <p className="muted">{account.login_id && '기존 비밀번호 사용 불가. '}현재 로그인 모두 종료.</p>}
          {work !== 'password' && (
            <>
              <label>
                회사 이메일
                <input type="email" value={email} maxLength={200} autoComplete="off" onChange={(event) => setEmail(event.target.value)} />
              </label>
              {!isOwn && (
                <>
                  <PlaceSelect label="팀" items={teams} value={place.team_id} onChange={(team_id) => setPlace({ ...place, team_id })} />
                  <PlaceSelect label="직위" items={positions} value={place.position_id} onChange={(position_id) => setPlace({ ...place, position_id })} />
                </>
              )}
              {losesOwn && <p className="notice warn">팀 변경 시 개인 추가 권한 {account.permissions.length}개 해제.</p>}
            </>
          )}
          <Failure error={error} />
          <div className="actions">
            <button type="button" disabled={isSending} onClick={close}>
              취소
            </button>
            <button type="submit" className="primary" disabled={isSending}>
              {{ move: '저장', password: making }[work]}
            </button>
          </div>
        </form>
      )}
    </dialog>
  )
}

const PlaceSelect = ({ label, items, value, onChange }: { label: string; items: { id: number; name: string }[]; value: number | null; onChange: (id: number | null) => void }) => (
  <label>
    {label}
    <select value={value ?? ''} onChange={(event) => onChange(event.target.value ? Number(event.target.value) : null)}>
      <option value="">없음</option>
      {items.map(({ id, name }) => (
        <option key={id} value={id}>
          {name}
        </option>
      ))}
    </select>
  </label>
)

const loadPermissions = async () => {
  const [accounts, teams, positions] = await Promise.all([consoleApi.accounts(), consoleApi.teams(), consoleApi.positions()])
  return { accounts: accounts.filter((account) => account.is_active), teams, positions }
}

const labelOf = (id: Permission) => PERMISSIONS.find((permission) => permission.id === id)?.label ?? id
const teamNames = (ids: number[], teams: Team[]) => ids.map((id) => teams.find((team) => team.id === id)?.name ?? '새로 등록된 팀').join(', ')

/** 직위에 권한을 붙이고, 직위만으로 모자란 직원에게는 따로 더 준다. 다음 요청부터 바로 적용된다 */
export function PermissionPage({ myNo }: { myNo: string }) {
  const loaded = useLoad(loadPermissions)
  const { data } = loaded
  const [open, setOpen] = useState<Account | null>(null)
  if (!data) return <Waiting {...loaded} />
  return (
    <>
      {loaded.error && <Waiting {...loaded} />}
      <Positions positions={data.positions} onChange={loaded.retry} />
      <section className="card">
        <h2>개인 추가 권한</h2>
        <ul className="rows">
          {data.accounts.map((account) => (
            <li key={account.id} className="row provider-row">
              <span>
                <b>{account.name}</b> <span className="small muted">{account.employee_no}</span>
                <span className="small muted policy-note">
                  {account.role === 'admin' ? '전체 관리자' : [account.team, account.position].filter(Boolean).join(' ') || '팀과 직위 없음'}
                  {account.permissions.map(({ permission, team_ids }) => (
                    <span key={permission} className="granted">
                      + {labelOf(permission)} ({team_ids ? teamNames(team_ids, data.teams) : '회사 전체'})
                    </span>
                  ))}
                </span>
              </span>
              <button disabled={account.employee_no === myNo} title={account.employee_no === myNo ? '본인 권한은 변경 불가' : undefined} aria-label={`${account.name} 권한 변경`} onClick={() => setOpen(account)}>
                변경
              </button>
            </li>
          ))}
        </ul>
      </section>
      {open && (
        <PermissionDialog
          account={open}
          teams={data.teams}
          onClose={() => {
            setOpen(null)
            loaded.retry()
          }}
        />
      )}
    </>
  )
}

function Positions({ positions, onChange }: { positions: Position[]; onChange: () => void }) {
  const [open, setOpen] = useState<{ position?: Position } | null>(null)
  const { isSending, error, send } = useSend()
  return (
    <section className="card permission-card">
      <div className="card-head">
        <h2>직위 권한</h2>
        <button className="primary" onClick={() => setOpen({})}>
          <Plus size={16} aria-hidden /> 직위 추가
        </button>
      </div>
      <Failure error={error} />
      {positions.length === 0 && <p className="muted home-empty">등록된 직위 없음.</p>}
      <ul className="rows">
        {positions.map((position) => (
          <li key={position.id} className="row provider-row">
            <span>
              <b>{position.name}</b>
              <span className="small muted policy-note">
                {position.permissions.length === 0 && '콘솔 권한 없음'}
                {position.permissions.map(({ permission, is_company }) => (
                  <span key={permission} className="granted">
                    {labelOf(permission)} ({is_company ? '회사 전체' : '소속 팀'})
                  </span>
                ))}
              </span>
            </span>
            <span className="account-buttons">
              <button aria-label={`${position.name} 권한 변경`} onClick={() => setOpen({ position })}>
                변경
              </button>
              <button
                disabled={isSending}
                aria-label={`${position.name} 직위 삭제`}
                onClick={() =>
                  void send(async () => {
                    await consoleApi.deletePosition(position.id)
                    onChange()
                  })
                }
              >
                삭제
              </button>
            </span>
          </li>
        ))}
      </ul>
      {open && (
        <PositionDialog
          {...open}
          onClose={() => {
            setOpen(null)
            onChange()
          }}
        />
      )}
    </section>
  )
}

/** 직위를 추가하거나, position이 있으면 그 직위의 권한을 바꾼다 */
function PositionDialog({ position, onClose }: { position?: Position; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const [picked, setPicked] = useState<Partial<Record<Permission, boolean>>>(() => Object.fromEntries((position?.permissions ?? []).map(({ permission, is_company }) => [permission, is_company])))
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    if (!position && !name.trim()) return setError('직위 이름 입력 필요')
    const permissions = PERMISSIONS.flatMap(({ id }): PositionGrant[] => (picked[id] === undefined ? [] : [{ permission: id, is_company: picked[id] }]))
    void send(async () => {
      const id = position?.id ?? (await consoleApi.createPosition(name.trim())).id
      await consoleApi.setPositionPermissions(id, permissions)
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} className="permission-dialog" onClose={onClose} aria-labelledby="position-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="position-title">{position ? `${position.name} 콘솔 권한` : '직위 추가'}</h2>
        {!position && (
          <label>
            직위 이름
            <input autoFocus value={name} maxLength={100} placeholder="예: 본부장" onChange={(event) => setName(event.target.value)} />
          </label>
        )}
        <fieldset className="permissions">
          <legend className="muted">부여할 권한</legend>
          {PERMISSIONS.map(({ id, label, byTeam, view }) => {
            const value = picked[id]
            return (
              <div key={id} className="position-permission">
                <label className="check">
                  <input type="checkbox" checked={value !== undefined} onChange={(event) => setPicked({ ...picked, [id]: event.target.checked ? !byTeam : undefined })} />
                  <span>
                    {label}
                    {view && value !== undefined && <span className="small muted"> '{labelOf(view)}' 함께 부여</span>}
                  </span>
                </label>
                {value !== undefined &&
                  (byTeam ? (
                    <select aria-label={`${label} 범위`} value={value ? 'company' : 'team'} onChange={(event) => setPicked({ ...picked, [id]: event.target.value === 'company' })}>
                      <option value="team">소속 팀</option>
                      <option value="company">회사 전체</option>
                    </select>
                  ) : (
                    <span className="small muted">회사 전체</span>
                  ))}
              </div>
            )
          })}
        </fieldset>
        <Failure error={error} />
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

/** 고른 권한과 적용할 팀. null이면 회사 전체 */
type Picked = Partial<Record<Permission, number[] | null>>

function PermissionDialog({ account, teams, onClose }: { account: Account; teams: Team[]; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [role, setRole] = useState(account.role)
  const [picked, setPicked] = useState<Picked>(() => Object.fromEntries(account.permissions.map(({ permission, team_ids }) => [permission, team_ids])))
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  function set(id: Permission, value: number[] | null | undefined) {
    const { [id]: _, ...rest } = picked
    setPicked(value === undefined ? rest : { ...rest, [id]: value })
  }
  function save(event: FormEvent) {
    event.preventDefault()
    const permissions = PERMISSIONS.flatMap(({ id }): Grant[] => (picked[id] === undefined ? [] : [{ permission: id, team_ids: picked[id] }]))
    const empty = permissions.find(({ team_ids }) => team_ids?.length === 0)
    if (role === 'employee' && empty) return setError(`'${labelOf(empty.permission)}' 적용 팀 선택 필요`)
    void send(async () => {
      await consoleApi.changeAccount(account.id, role === 'admin' ? { role } : { role, permissions })
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} className="permission-dialog" onClose={onClose} aria-labelledby="permission-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="permission-title">{account.name} 개인 추가 권한</h2>
        <label>
          구분
          <select value={role} onChange={(event) => setRole(event.target.value as Role)}>
            <option value="employee">직원</option>
            <option value="admin">전체 관리자</option>
          </select>
        </label>
        {role === 'admin' ? (
          <p className="notice warn">콘솔 전체 권한 부여.</p>
        ) : (
          <fieldset className="permissions">
            <legend className="muted">추가할 권한</legend>
            {PERMISSIONS.map(({ id, label, byTeam, view }) => {
              const value = picked[id]
              return (
                <div key={id}>
                  <label className="check">
                    <input type="checkbox" checked={value !== undefined} onChange={(event) => set(id, event.target.checked ? (byTeam ? [] : null) : undefined)} />
                    <span>
                      {label}
                      {view && value !== undefined && <span className="small muted"> '{labelOf(view)}' 함께 부여</span>}
                    </span>
                  </label>
                  {byTeam && value !== undefined && (
                    <div className="permission-teams" role="group" aria-label={`${label} 권한 적용 팀`}>
                      <label className="check">
                        <input type="checkbox" checked={value === null} onChange={(event) => set(id, event.target.checked ? null : [])} />
                        회사 전체
                      </label>
                      {value !== null &&
                        teams.map((team) => (
                          <label key={team.id} className="check">
                            <input type="checkbox" checked={value.includes(team.id)} onChange={(event) => set(id, event.target.checked ? [...value, team.id] : value.filter((other) => other !== team.id))} />
                            {team.name}
                          </label>
                        ))}
                    </div>
                  )}
                </div>
              )
            })}
          </fieldset>
        )}
        <Failure error={error} />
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

function resultOf({ status_code }: AdminAction): string {
  if (status_code === null) return '확인 불가'
  return status_code < 400 ? '완료' : `실패 (${status_code})`
}

/** 누가 언제 어떤 설정을 바꿨는지. 고치거나 지울 수 없다 */
export function ActionPage() {
  const loaded = useLoad(consoleApi.adminActions)
  const { data } = loaded
  return (
    <section className="card">
      <h2>
        작업 기록 <span className="muted">최근 100건</span>
      </h2>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data?.length === 0 && <p className="muted home-empty">기록 없음.</p>}
      {data && data.length > 0 && (
        <table className="usage-table action-table">
          <thead>
            <tr className="small muted">
              <th>작업</th>
              <th>작업자</th>
              <th>결과</th>
              <th>시각</th>
            </tr>
          </thead>
          <tbody>
            {data.map((action) => (
              <tr key={action.id}>
                <th scope="row">
                  {action.action}
                  <span className="small muted policy-note action-details">
                    {action.path} {action.details !== null && JSON.stringify(action.details)}
                  </span>
                </th>
                <td data-label="작업자">
                  {action.name} <span className="small muted">{action.employee_no}</span>
                </td>
                <td data-label="결과">{resultOf(action)}</td>
                <td data-label="시각">{exactTime(action.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}
