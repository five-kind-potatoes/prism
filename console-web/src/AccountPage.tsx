import { Plus, Upload } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { type Account, type AdminAction, consoleApi, type Grant, type Permission, type Place, type Position, type PositionGrant, type Role, type Team } from './consoleApi'
import { exactTime } from './format'
import { Secret, useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { RosterDialog } from './RosterDialog'

export const ACCOUNT_PAGE = '조직/사용자관리'
export const PERMISSION_PAGE = '조직/권한관리'
export const ACTION_PAGE = '감사/작업 기록'

/** 나눠 줄 수 있는 권한. 서버(app/auth.py)와 같다. byTeam이면 팀을 골라서 줄 수 있다 */
const PERMISSIONS: { id: Permission; label: string; byTeam?: true; view?: Permission }[] = [
  { id: 'budget.view', label: '예산 보기', byTeam: true },
  { id: 'budget.edit', label: '예산과 한도 바꾸기', byTeam: true, view: 'budget.view' },
  { id: 'key.view', label: 'Prism 키 보기', byTeam: true },
  { id: 'key.edit', label: 'Prism 키 발급, 교체, 폐기', byTeam: true, view: 'key.view' },
  { id: 'record.view', label: 'AI 사용 기록 보기', byTeam: true },
  { id: 'stats.view', label: '통계 보기', byTeam: true },
  { id: 'model.view', label: '모델과 별칭 보기' },
  { id: 'model.edit', label: '모델과 별칭 바꾸기', view: 'model.view' },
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
type Work = 'new' | 'move' | 'password'

/** 챗봇과 콘솔에 로그인하는 계정. 콘솔 권한은 권한관리에서 나눠 준다 */
export function AccountPage({ myNo }: { myNo: string }) {
  const loaded = useLoad(loadAccounts)
  const { data } = loaded
  const [open, setOpen] = useState<{ work: Work; account?: Account } | null>(null)
  const [isRosterOpen, setIsRosterOpen] = useState(false)
  const { isSending, error, send } = useSend()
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
          <button className="primary" disabled={!data} onClick={() => setOpen({ work: 'new' })}>
            <Plus size={16} aria-hidden /> 계정 등록
          </button>
        </span>
      </div>
      <p className="muted">{data?.hasPasswords ? '등록한 직원은 챗봇에 로그인할 수 있어요.' : '등록한 직원은 회사 계정으로 로그인해요. 비밀번호는 전체 관리자만 있어요.'} 콘솔 권한은 직위를 따라가고, 팀이나 직위를 바꾸면 바로 바뀌어요.</p>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      <Failure error={error} />
      {data && data.accounts.length > 0 && (
        <table className="usage-table">
          <thead>
            <tr className="small muted">
              <th>이름</th>
              <th>팀</th>
              <th>직위</th>
              <th>상태</th>
              <th aria-label="바꾸기" />
            </tr>
          </thead>
          <tbody>
            {data.accounts.map((account) => (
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
                <td data-label="상태">{account.is_active ? '사용 중' : <span className="muted">꺼짐</span>}</td>
                <td>
                  <span className="account-buttons">
                    <button aria-label={`${account.name} 정보 변경`} onClick={() => setOpen({ work: 'move', account })}>
                      정보 변경
                    </button>
                    {account.is_company_linked && (
                      <button
                        disabled={isSending}
                        title="다음에 회사 계정으로 들어올 때 다시 연결돼요. 지금 로그인한 화면에서는 나가게 돼요."
                        aria-label={`${account.name} 회사 계정 연결 끊기`}
                        onClick={() =>
                          void send(async () => {
                            await consoleApi.unlinkCompanyLogin(account.id)
                            loaded.retry()
                          })
                        }
                      >
                        회사 연결 끊기
                      </button>
                    )}
                    {(data.hasPasswords || account.role === 'admin') && (
                      <button aria-label={`${account.name} 비밀번호 ${account.login_id ? '재설정' : '만들기'}`} onClick={() => setOpen({ work: 'password', account })}>
                        비밀번호 {account.login_id ? '재설정' : '만들기'}
                      </button>
                    )}
                    <button
                      disabled={isSending || account.employee_no === myNo}
                      title={account.employee_no === myNo ? '자기 계정은 끌 수 없어요' : undefined}
                      aria-label={`${account.name} 계정 ${account.is_active ? '끄기' : '켜기'}`}
                      onClick={() =>
                        void send(async () => {
                          await consoleApi.changeAccount(account.id, { is_active: !account.is_active })
                          loaded.retry()
                        })
                      }
                    >
                      {account.is_active ? '끄기' : '켜기'}
                    </button>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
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
      {open && data && (
        <AccountDialog
          {...open}
          isOwn={open.account?.employee_no === myNo}
          teams={data.teams}
          positions={data.positions}
          hasPasswords={data.hasPasswords}
          onClose={() => {
            setOpen(null)
            loaded.retry()
          }}
        />
      )}
    </section>
  )
}

/** 비밀번호는 서버가 만들어 한 번만 보여준다. 직원 비밀번호를 꺼 두었으면 직원을 등록해도 만들지 않는다 */
function AccountDialog({ work, account, teams, positions, hasPasswords, isOwn, onClose }: { work: Work; account?: Account; teams: Team[]; positions: Position[]; hasPasswords: boolean; isOwn: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [employeeNo, setEmployeeNo] = useState('')
  const [loginId, setLoginId] = useState('')
  const [email, setEmail] = useState(account?.email ?? '')
  const [name, setName] = useState(account?.name ?? '')
  const [place, setPlace] = useState<Place>({ team_id: account?.team_id ?? null, position_id: account?.position_id ?? null })
  const [password, setPassword] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const close = () => dialog.current?.close()
  function save(event: FormEvent) {
    event.preventDefault()
    if (!account && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(employeeNo.trim())) return setError('사번은 영문, 숫자, 점, 밑줄, 하이픈으로 입력해 주세요')
    if (!account && !name.trim()) return setError('이름을 입력해 주세요')
    void send(async () => {
      if (!account) {
        const made = await consoleApi.createAccount(employeeNo.trim(), name.trim(), loginId.trim(), email.trim(), place)
        if (made.password) setPassword(made.password)
        else close()
      } else if (work === 'password') setPassword((await consoleApi.resetPassword(account.id)).password)
      else {
        await consoleApi.changeAccount(account.id, { ...(isOwn ? {} : place), email: email.trim() || null })
        close()
      }
    })
  }
  const making = account?.login_id ? '재설정' : '만들기'
  const title = { new: '계정 등록', move: `${name} 님의 정보`, password: account?.login_id ? `${name} 님의 비밀번호를 재설정할까요?` : `${name} 님의 비밀번호를 만들까요?` }[work]
  const losesOwn = account !== undefined && account.permissions.length > 0 && place.team_id !== account.team_id
  return (
    <dialog ref={dialog} onClose={onClose} onKeyDown={(event) => (password || isSending) && event.key === 'Escape' && event.preventDefault()} aria-labelledby={password ? 'key-title' : 'account-title'}>
      {password ? (
        <Secret title={`${name.trim()} 님의 비밀번호`} notice="이 창을 닫으면 비밀번호를 다시 볼 수 없어요. 지금 복사해서 본인에게만 전해 주세요." secret={password} onClose={close} />
      ) : (
        <form onSubmit={save} onChange={() => setError('')}>
          <h2 id="account-title">{title}</h2>
          {work === 'password' && <p className="muted">새 비밀번호를 만들어요. {account?.login_id && '이전 비밀번호는 쓸 수 없고, '}로그인한 화면에서도 모두 나가게 돼요.</p>}
          {work === 'new' && (
            <>
              <label>
                사번
                <input autoFocus value={employeeNo} maxLength={50} placeholder="예: emp-001" autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => setEmployeeNo(event.target.value)} />
                <span className="small muted">요청 기록에 남는 이름이라 나중에 바꿀 수 없어요.</span>
              </label>
              <label>
                이름
                <input value={name} maxLength={100} autoComplete="off" onChange={(event) => setName(event.target.value)} />
              </label>
              {hasPasswords && (
                <label>
                  로그인 아이디
                  <input value={loginId} maxLength={100} placeholder="비워 두면 사번" autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => setLoginId(event.target.value)} />
                </label>
              )}
            </>
          )}
          {work !== 'password' && (
            <>
              <label>
                회사 이메일
                <input type="email" value={email} maxLength={200} placeholder="회사 로그인을 이메일로 연결할 때만" autoComplete="off" onChange={(event) => setEmail(event.target.value)} />
              </label>
              {isOwn ? (
                <p className="small muted">자기 팀과 직위는 다른 전체 관리자가 바꿀 수 있어요.</p>
              ) : (
                <>
                  <PlaceSelect label="팀" items={teams} value={place.team_id} onChange={(team_id) => setPlace({ ...place, team_id })} />
                  <PlaceSelect label="직위" items={positions} value={place.position_id} onChange={(position_id) => setPlace({ ...place, position_id })} />
                </>
              )}
              {losesOwn && <p className="notice warn">팀을 옮기면 이 직원에게 따로 준 콘솔 권한 {account.permissions.length}개는 꺼져요.</p>}
            </>
          )}
          <Failure error={error} />
          <div className="actions">
            <button type="button" disabled={isSending} onClick={close}>
              취소
            </button>
            <button type="submit" className="primary" disabled={isSending}>
              {{ new: '등록', move: '저장', password: making }[work]}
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
        <p className="muted">직위 권한만으로 모자랄 때 한 사람에게 더 줘요. 그 직원이 팀을 옮기면 꺼져요.</p>
        <ul className="rows">
          {data.accounts.map((account) => (
            <li key={account.id} className="row provider-row">
              <span>
                <b>{account.name}</b> <span className="small muted">{account.employee_no}</span>
                <span className="small muted policy-note">
                  {account.role === 'admin' ? '전체 관리자 (콘솔 전부)' : [account.team, account.position].filter(Boolean).join(' ') || '팀과 직위 없음'}
                  {account.permissions.map(({ permission, team_ids }) => (
                    <span key={permission} className="granted">
                      + {labelOf(permission)} ({team_ids ? teamNames(team_ids, data.teams) : '회사 전체'})
                    </span>
                  ))}
                </span>
              </span>
              <button disabled={account.employee_no === myNo} title={account.employee_no === myNo ? '자기 권한은 바꿀 수 없어요' : undefined} aria-label={`${account.name} 권한 바꾸기`} onClick={() => setOpen(account)}>
                바꾸기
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
      <p className="muted">직위에 콘솔 권한을 붙여 두면, 직원의 팀이나 직위가 바뀔 때 권한도 따라 바뀌어요.</p>
      <Failure error={error} />
      {positions.length === 0 && <p className="muted home-empty">등록된 직위가 없어요.</p>}
      <ul className="rows">
        {positions.map((position) => (
          <li key={position.id} className="row provider-row">
            <span>
              <b>{position.name}</b>
              <span className="small muted policy-note">
                {position.permissions.length === 0 && '콘솔 권한 없음'}
                {position.permissions.map(({ permission, is_company }) => (
                  <span key={permission} className="granted">
                    {labelOf(permission)} ({is_company ? '회사 전체' : '자기 팀'})
                  </span>
                ))}
              </span>
            </span>
            <span className="account-buttons">
              <button aria-label={`${position.name} 권한 바꾸기`} onClick={() => setOpen({ position })}>
                바꾸기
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
    if (!position && !name.trim()) return setError('직위 이름을 입력해 주세요')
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
        <h2 id="position-title">{position ? `${position.name}의 콘솔 권한` : '직위 추가'}</h2>
        {!position && (
          <label>
            직위 이름
            <input autoFocus value={name} maxLength={100} placeholder="예: 본부장" onChange={(event) => setName(event.target.value)} />
          </label>
        )}
        <fieldset className="permissions">
          <legend className="muted">붙일 권한</legend>
          {PERMISSIONS.map(({ id, label, byTeam, view }) => {
            const value = picked[id]
            return (
              <div key={id} className="position-permission">
                <label className="check">
                  <input type="checkbox" checked={value !== undefined} onChange={(event) => setPicked({ ...picked, [id]: event.target.checked ? !byTeam : undefined })} />
                  <span>
                    {label}
                    {view && value !== undefined && <span className="small muted"> '{labelOf(view)}'도 함께 줘요</span>}
                  </span>
                </label>
                {value !== undefined &&
                  (byTeam ? (
                    <select aria-label={`${label} 범위`} value={value ? 'company' : 'team'} onChange={(event) => setPicked({ ...picked, [id]: event.target.value === 'company' })}>
                      <option value="team">자기 팀</option>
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
    if (role === 'employee' && empty) return setError(`'${labelOf(empty.permission)}'를 쓸 팀을 골라 주세요`)
    void send(async () => {
      await consoleApi.changeAccount(account.id, role === 'admin' ? { role } : { role, permissions })
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} className="permission-dialog" onClose={onClose} aria-labelledby="permission-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="permission-title">{account.name} 님의 개인 추가 권한</h2>
        <label>
          구분
          <select value={role} onChange={(event) => setRole(event.target.value as Role)}>
            <option value="employee">직원</option>
            <option value="admin">전체 관리자</option>
          </select>
        </label>
        {role === 'admin' ? (
          <p className="notice warn">콘솔의 모든 기능을 쓰고, 다른 사람의 계정과 권한도 바꿀 수 있어요.{!account.login_id && ' 비밀번호는 사용자관리에서 만들어 주세요.'}</p>
        ) : (
          <fieldset className="permissions">
            <legend className="muted">직위 권한에 더할 권한</legend>
            {PERMISSIONS.map(({ id, label, byTeam, view }) => {
              const value = picked[id]
              return (
                <div key={id}>
                  <label className="check">
                    <input type="checkbox" checked={value !== undefined} onChange={(event) => set(id, event.target.checked ? (byTeam ? [] : null) : undefined)} />
                    <span>
                      {label}
                      {view && value !== undefined && <span className="small muted"> '{labelOf(view)}'도 함께 줘요</span>}
                    </span>
                  </label>
                  {byTeam && value !== undefined && (
                    <div className="permission-teams" role="group" aria-label={`${label} 권한을 쓸 팀`}>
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
  if (status_code === null) return '결과 모름'
  return status_code < 400 ? '완료' : `실패 (${status_code})`
}

/** 누가 언제 어떤 설정을 바꿨는지. 고치거나 지울 수 없다 */
export function ActionPage() {
  const loaded = useLoad(consoleApi.adminActions)
  const { data } = loaded
  return (
    <section className="card">
      <h2>작업 기록</h2>
      <p className="muted">콘솔에서 설정을 바꾼 기록을 최근 100건까지 보여줘요. 키와 비밀번호는 가려서 남겨요.</p>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data?.length === 0 && <p className="muted home-empty">아직 기록이 없어요.</p>}
      {data && data.length > 0 && (
        <table className="usage-table action-table">
          <thead>
            <tr className="small muted">
              <th>작업</th>
              <th>한 사람</th>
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
                <td data-label="한 사람">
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
