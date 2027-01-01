import { type FormEvent, useEffect, useRef, useState } from 'react'
import { type Account, consoleApi, type Role, type Team } from './consoleApi'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { inTree } from './orgTree'
import { usePeopleFilter } from './peopleFilter'
import { hasScope, isCompany, roleName, ROLES } from './roles'

const load = async () => {
  const [accounts, teams, positions] = await Promise.all([consoleApi.accounts(), consoleApi.teams(), consoleApi.positions()])
  return { accounts: accounts.filter((account) => account.is_active), teams, positions }
}
const nameOf = (id: number, teams: Team[]) => teams.find((team) => team.id === id)?.name ?? '새로 등록된 팀'

/** 사람마다 콘솔 역할과 맡을 조직을 정한다. 직위와는 상관없다. 다음 요청부터 바로 적용된다 */
export function PermissionPage({ myNo }: { myNo: string }) {
  const loaded = useLoad(load)
  const { data } = loaded
  const accounts = data?.accounts ?? []
  const people = usePeopleFilter(accounts, data?.teams ?? [], data?.positions ?? [])
  const [role, setRole] = useState<Role | ''>('')
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set())
  const [open, setOpen] = useState<Account[] | null>(null)
  if (!data) return <Waiting {...loaded} />
  const shown = people.shown.filter((account) => !role || account.role === role)
  const free = shown.filter((account) => account.employee_no !== myNo)
  // 고른 뒤에 조건을 바꿔 안 보이게 된 사람은 바꾸지 않는다
  const chosen = free.filter(({ id }) => picked.has(id))
  const pick = (ids: number[], isOn: boolean) => setPicked(new Set(isOn ? [...picked, ...ids] : [...picked].filter((id) => !ids.includes(id))))
  return (
    <>
      {loaded.error && <Waiting {...loaded} />}
      <section className="card role-card">
        <h2>역할</h2>
        <ul className="rows">
          {ROLES.map(({ id, name, about }) => (
            <li key={id} className="row provider-row">
              <span>
                <b>{name}</b>
                <span className="small muted policy-note">{about}</span>
              </span>
              <span>{accounts.filter((account) => account.role === id).length}명</span>
            </li>
          ))}
        </ul>
      </section>
      <section className="card">
        <div className="card-head">
          <h2>사람별 역할</h2>
          <button className="primary" disabled={chosen.length === 0} onClick={() => setOpen(chosen)}>
            {chosen.length > 0 ? `${chosen.length}명 역할 변경` : '역할 변경'}
          </button>
        </div>
        <div className="filters account-filters">
          {people.filters(
            <select className="short" aria-label="역할 선택" value={role} onChange={(event) => setRole(event.target.value as Role | '')}>
              <option value="">모든 역할</option>
              {ROLES.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>,
          )}
          <span className="small muted" role="status">
            {shown.length}명
          </span>
          {(people.isFiltered || role) && (
            <button className="link small" onClick={() => (people.clear(), setRole(''))}>
              조건 지우기
            </button>
          )}
        </div>
        {shown.length === 0 ? (
          <p className="muted home-empty">조건에 맞는 직원 없음.</p>
        ) : (
          <table className="usage-table role-table">
            <thead>
              <tr className="small muted">
                <th>
                  <label className="check">
                    <input type="checkbox" aria-label="보이는 사람 모두 선택" disabled={free.length === 0} checked={free.length > 0 && chosen.length === free.length} onChange={(event) => pick(free.map(({ id }) => id), event.target.checked)} />
                    이름
                  </label>
                </th>
                <th>팀</th>
                <th>직위</th>
                <th>역할</th>
                <th>맡은 조직</th>
                <th aria-label="관리" />
              </tr>
            </thead>
            <tbody>
              {shown.map((account) => {
                const isMine = account.employee_no === myNo
                const title = isMine ? '본인 역할은 변경 불가' : undefined
                return (
                  <tr key={account.id}>
                    <th scope="row">
                      <label className="check">
                        <input type="checkbox" aria-label={`${account.name} 선택`} title={title} disabled={isMine} checked={picked.has(account.id) && !isMine} onChange={(event) => pick([account.id], event.target.checked)} />
                        <span>
                          {account.name}
                          <span className="small muted policy-note">{account.employee_no}</span>
                        </span>
                      </label>
                    </th>
                    <td data-label="팀">{account.team ?? '-'}</td>
                    <td data-label="직위">{account.position ?? '-'}</td>
                    <td data-label="역할">{account.role === 'employee' ? <span className="muted">{roleName(account.role)}</span> : <b>{roleName(account.role)}</b>}</td>
                    <td data-label="맡은 조직">{isCompany(account.role) ? '회사 전체' : account.scope_ids.map((id) => nameOf(id, data.teams)).join(', ') || '-'}</td>
                    <td>
                      <span className="account-buttons">
                        <button disabled={isMine} title={title} aria-label={`${account.name} 역할 변경`} onClick={() => setOpen([account])}>
                          변경
                        </button>
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </section>
      {open && (
        <RoleDialog
          people={open}
          teams={data.teams}
          onClose={(isSaved) => {
            setOpen(null)
            if (!isSaved) return
            setPicked(new Set())
            loaded.retry()
          }}
        />
      )}
    </>
  )
}

function RoleDialog({ people, teams, onClose }: { people: Account[]; teams: Team[]; onClose: (isSaved: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const isSaved = useRef(false)
  const only = people.length === 1 ? people[0] : undefined
  const alone = people.filter(({ team_id }) => team_id === null)
  const [role, setRole] = useState<Role | ''>(only?.role ?? '')
  const [ids, setIds] = useState<number[]>(only?.scope_ids ?? [])
  /** 각자 자기가 속한 조직을 맡는다 */
  const [isOwn, setIsOwn] = useState(alone.length === 0 && (!only || only.scope_ids.length === 0 || (only.scope_ids.length === 1 && only.scope_ids[0] === only.team_id)))
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const tree = inTree(teams)
  // 위 조직을 맡으면 아래는 저절로 들어간다. 따로 고른 아래 조직은 뺀다
  const covered = new Set(tree.filter(({ team }) => ids.includes(team.id)).flatMap(({ below }) => below.map(({ id }) => id)))

  function save(event: FormEvent) {
    event.preventDefault()
    if (!role) return setError('역할 선택 필요.')
    if (hasScope(role) && !isOwn && ids.length === 0) return setError('맡을 조직 선택 필요.')
    void send(async () => {
      const team_ids = hasScope(role) && !isOwn ? ids.filter((id) => !covered.has(id)) : null
      await consoleApi.setRoles({ account_ids: people.map(({ id }) => id), role, team_ids })
      isSaved.current = true
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} className="permission-dialog" onClose={() => onClose(isSaved.current)} aria-labelledby="role-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="role-title">{only ? `${only.name} 역할` : `${people.length}명 역할`}</h2>
        {!only && <p className="small muted">{people.slice(0, 5).map(({ name }) => name).join(', ')}{people.length > 5 && ` 외 ${people.length - 5}명`}</p>}
        <fieldset className="permissions">
          <legend className="muted">역할</legend>
          {ROLES.map(({ id, name, about }) => (
            <label key={id} className="check">
              <input type="radio" name="role" checked={role === id} onChange={() => setRole(id)} />
              <span>
                {name}
                <span className="small muted policy-note">{about}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {role && hasScope(role) && (
          <fieldset className="permissions">
            <legend className="muted">맡을 조직 (그 아래 조직까지 모두)</legend>
            <label className="check">
              <input type="radio" name="scope" disabled={alone.length > 0} checked={isOwn} onChange={() => setIsOwn(true)} />
              <span>
                {only?.team ? `소속 조직 (${only.team})` : '각자 소속 조직'}
                {alone.length > 0 && <span className="small muted policy-note">소속 팀이 없는 사람 있음: {alone.map(({ name }) => name).join(', ')}</span>}
              </span>
            </label>
            <label className="check">
              <input type="radio" name="scope" checked={!isOwn} onChange={() => setIsOwn(false)} />
              직접 고르기
            </label>
            {!isOwn && (
              <div className="role-teams" role="group" aria-label="맡을 조직">
                {tree.map(({ team, depth }) => (
                  <label key={team.id} className="check" style={{ paddingLeft: depth * 20 }}>
                    <input
                      type="checkbox"
                      disabled={covered.has(team.id)}
                      checked={ids.includes(team.id) || covered.has(team.id)}
                      onChange={(event) => setIds(event.target.checked ? [...ids, team.id] : ids.filter((id) => id !== team.id))}
                    />
                    {team.name}
                  </label>
                ))}
              </div>
            )}
          </fieldset>
        )}
        {role === 'admin' && <p className="notice warn">콘솔의 모든 기능 사용 가능. 다른 사람의 역할도 변경 가능.</p>}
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

const Failure = ({ error }: { error: string }) =>
  error && (
    <p role="alert" className="notice danger">
      {error}
    </p>
  )
