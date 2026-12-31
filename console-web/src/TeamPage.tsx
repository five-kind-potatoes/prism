import { Plus, UserPlus, Users } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import { ACCOUNT_PAGE } from './AccountPage'
import { BUDGET_PAGE } from './BudgetPage'
import { type Account, consoleApi, type Position, type Team } from './consoleApi'
import { exactTime } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can, ifCan } from './login'
import { pageLink } from './menu'

export const TEAM_PAGE = '조직/조직관리'

type TeamRow = Team & {
  requests: number
  services: number
  members: Account[]
}

type TeamData = {
  teams: TeamRow[]
  accounts: Account[]
  positions: Position[]
}

const memberSummary = (members: Account[]) => {
  if (members.length === 0) return '소속 팀원 없음'
  const head = members
    .slice(0, 3)
    .map((m) => m.name)
    .join(', ')
  return members.length > 3 ? `${head} 외 ${members.length - 3}명` : head
}

/** 팀 목록, 등록, 팀별 소속 팀원 관리. 예산과 키는 팀마다 따로 정한다 */
export function TeamPage({ isAdmin, myNo }: { isAdmin: boolean; myNo: string }) {
  const load = useCallback(async (): Promise<TeamData> => {
    const [teams, usage, keys, accounts, positions] = await Promise.all([
      consoleApi.teams(),
      ifCan('budget.view', consoleApi.usage, []),
      ifCan('key.view', consoleApi.keys, []),
      isAdmin ? consoleApi.accounts() : Promise.resolve([]),
      isAdmin ? consoleApi.positions() : Promise.resolve([]),
    ])
    return {
      teams: teams.map((team) => ({
        ...team,
        requests: usage.find((u) => u.team_id === team.id)?.requests ?? 0,
        services: new Set(keys.filter((key) => key.team_id === team.id && (key.status === '사용 중' || key.status === '교체됨')).map((key) => key.name)).size,
        members: accounts.filter((account) => account.team_id === team.id),
      })),
      accounts,
      positions,
    }
  }, [isAdmin])

  const loaded = useLoad(load, isAdmin ? 1 : 0)
  const { data } = loaded
  const [isNewOpen, setIsNewOpen] = useState(false)
  const [managingTeamId, setManagingTeamId] = useState<number | null>(null)
  const managingTeam = data?.teams.find((t) => t.id === managingTeamId) ?? null
  const unassigned = data ? data.accounts.filter((a) => a.team_id === null) : []

  return (
    <div className="team-page">
      <section className="card">
        <div className="card-head">
          <h2>
            팀 <span className="muted">{data?.teams.length}</span>
          </h2>
          <button className="primary" onClick={() => setIsNewOpen(true)}>
            <Plus size={16} aria-hidden /> 팀 등록
          </button>
        </div>
        <p className="muted">
          팀마다 예산과 Prism 키를 따로 정해요. 예산은 <a href={pageLink(BUDGET_PAGE)}>예산 배분</a>에서, 새 계정은 <a href={pageLink(ACCOUNT_PAGE)}>사용자관리</a>에서 등록해요.
        </p>
        {(!data || loaded.error) && <Waiting {...loaded} />}
        {data?.teams.length === 0 && <p className="muted home-empty">등록된 팀이 없어요.</p>}
        {data && data.teams.length > 0 && (
          <table className="usage-table">
            <thead>
              <tr className="small muted">
                <th>팀</th>
                {isAdmin && <th>팀원</th>}
                <th>키를 쓰는 서비스</th>
                <th>이번 달 요청</th>
                <th>등록일</th>
                {isAdmin && <th aria-label="관리" />}
              </tr>
            </thead>
            <tbody>
              {data.teams.map((team) => (
                <tr key={team.id}>
                  <th scope="row">
                    {team.name}
                    {isAdmin && <span className="small muted policy-note">{memberSummary(team.members)}</span>}
                  </th>
                  {isAdmin && <td data-label="팀원">{team.members.length}명</td>}
                  <td data-label="키를 쓰는 서비스">{can('key.view', team.id) ? `${team.services}개` : '-'}</td>
                  <td data-label="이번 달 요청">{can('budget.view', team.id) ? `${team.requests.toLocaleString('ko-KR')}건` : '-'}</td>
                  <td data-label="등록일">{exactTime(team.created_at).slice(0, 10)}</td>
                  {isAdmin && (
                    <td className="team-actions-cell">
                      <button aria-label={`${team.name} 팀원 관리`} onClick={() => setManagingTeamId(team.id)}>
                        <Users size={15} aria-hidden /> 팀원 관리
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {isAdmin && data && data.teams.length > 0 && unassigned.length > 0 && (
        <UnassignedMembersCard accounts={unassigned} teams={data.teams} myNo={myNo} onChanged={loaded.retry} />
      )}

      {isNewOpen && (
        <TeamDialog
          onClose={() => {
            setIsNewOpen(false)
            loaded.retry()
          }}
        />
      )}

      {isAdmin && managingTeam && data && (
        <TeamMembersDialog
          team={managingTeam}
          accounts={data.accounts}
          positions={data.positions}
          myNo={myNo}
          onChanged={loaded.retry}
          onClose={() => setManagingTeamId(null)}
        />
      )}
    </div>
  )
}

function UnassignedMembersCard({ accounts, teams, myNo, onChanged }: { accounts: Account[]; teams: Team[]; myNo: string; onChanged: () => void }) {
  const [pickedTeams, setPickedTeams] = useState<Record<number, number>>({})
  const { isSending, error, setError, send } = useSend()
  const defaultTeamId = teams[0]?.id ?? 0

  return (
    <section className="card">
      <h2>
        팀 미배정 계정 <span className="muted">{accounts.length}</span>
      </h2>
      <p className="muted">팀에 배정되지 않은 직원이에요. 팀을 고르면 직원용 Prism 키 발급과 팀 예산에 바로 연결돼요.</p>
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      <ul className="rows">
        {accounts.map((account) => {
          const isOwn = account.employee_no === myNo
          const targetTeamId = pickedTeams[account.id] ?? defaultTeamId
          return (
            <li key={account.id} className="row provider-row">
              <span>
                <b>{account.name}</b> <span className="small muted">{account.employee_no}</span>
                <span className="small muted policy-note">
                  {account.role === 'admin' ? '전체 관리자' : (account.position ?? '직위 없음')}
                  {!account.is_active && ' · 중지'}
                  {account.permissions.length > 0 && ` · 팀 변경 시 개인 추가 권한 ${account.permissions.length}개 해제`}
                </span>
              </span>
              {isOwn ? (
                <span className="small muted">본인 계정은 팀 변경 불가</span>
              ) : (
                <span className="team-member-controls">
                  <select
                    aria-label={`${account.name} 배정할 팀`}
                    value={targetTeamId}
                    disabled={isSending}
                    onChange={(event) => {
                      setError('')
                      setPickedTeams((before) => ({ ...before, [account.id]: Number(event.target.value) }))
                    }}
                  >
                    {teams.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                  <button
                    className="primary"
                    disabled={isSending || !targetTeamId}
                    onClick={() =>
                      void send(async () => {
                        await consoleApi.changeAccount(account.id, { team_id: targetTeamId })
                        onChanged()
                      })
                    }
                  >
                    배정
                  </button>
                </span>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function TeamMembersDialog({
  team,
  accounts,
  positions,
  myNo,
  onChanged,
  onClose,
}: {
  team: TeamRow
  accounts: Account[]
  positions: Position[]
  myNo: string
  onChanged: () => void
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { isSending, error, setError, send } = useSend()
  const [selectedId, setSelectedId] = useState(0)
  const [assignPosId, setAssignPosId] = useState<number | null>(null)
  const [confirmRemoveId, setConfirmRemoveId] = useState<number | null>(null)

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  // 팀에 속하지 않은 계정 중 본인 제외. 미배정 계정을 먼저 보여준다
  const candidates = accounts
    .filter((a) => a.team_id !== team.id && a.employee_no !== myNo)
    .sort((a, b) => Number(a.team_id !== null) - Number(b.team_id !== null) || a.name.localeCompare(b.name, 'ko-KR'))
  const selected = candidates.find((c) => c.id === selectedId) ?? null

  function pickCandidate(id: number) {
    setError('')
    setSelectedId(id)
    const found = candidates.find((c) => c.id === id)
    setAssignPosId(found?.position_id ?? null)
  }

  function assignMember(event: FormEvent) {
    event.preventDefault()
    if (!selected) return setError('배정할 직원을 골라 주세요')
    void send(async () => {
      await consoleApi.changeAccount(selected.id, { team_id: team.id, position_id: assignPosId })
      setSelectedId(0)
      setAssignPosId(null)
      onChanged()
    })
  }

  function updatePosition(member: Account, position_id: number | null) {
    setError('')
    void send(async () => {
      await consoleApi.changeAccount(member.id, { position_id })
      onChanged()
    })
  }

  function removeMember(member: Account) {
    if (member.permissions.length > 0 && confirmRemoveId !== member.id) {
      setConfirmRemoveId(member.id)
      return
    }
    setError('')
    void send(async () => {
      await consoleApi.changeAccount(member.id, { team_id: null })
      setConfirmRemoveId(null)
      onChanged()
    })
  }

  return (
    <dialog ref={dialog} className="team-members-dialog" onClose={onClose} onKeyDown={(event) => isSending && event.key === 'Escape' && event.preventDefault()} aria-labelledby="team-members-title">
      <div className="dialog-body">
        <h2 id="team-members-title">
          {team.name} 팀원 관리 <span className="muted">{team.members.length}명</span>
        </h2>
        <p className="muted">
          소속 팀원을 배정하거나 직위를 바꿀 수 있어요. 새 계정은{' '}
          <a href={pageLink(ACCOUNT_PAGE)} onClick={() => dialog.current?.close()}>
            사용자관리
          </a>
          에서 등록해요.
        </p>

        <form className="team-assign-form" onSubmit={assignMember}>
          <h3>팀원 배정</h3>
          {candidates.length === 0 ? (
            <p className="small muted">추가로 배정할 수 있는 계정이 없어요.</p>
          ) : (
            <>
              <div className="team-assign-bar">
                <label>
                  직원
                  <select value={selected?.id ?? 0} disabled={isSending} onChange={(event) => pickCandidate(Number(event.target.value))}>
                    <option value={0}>선택</option>
                    {candidates.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.employee_no}) · {c.team ?? '팀 없음'}
                        {!c.is_active ? ' · 중지' : ''}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  직위
                  <select value={assignPosId ?? ''} disabled={isSending || !selected} onChange={(event) => setAssignPosId(event.target.value ? Number(event.target.value) : null)}>
                    <option value="">없음</option>
                    {positions.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="submit" className="primary" disabled={isSending || !selected}>
                  <UserPlus size={15} aria-hidden /> 배정
                </button>
              </div>
              {selected && selected.permissions.length > 0 && (
                <p className="notice warn">팀 변경 시 {selected.name}님의 개인 추가 권한 {selected.permissions.length}개가 해제돼요.</p>
              )}
            </>
          )}
        </form>

        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}

        <div>
          <h3>소속 팀원</h3>
          {team.members.length === 0 ? (
            <p className="muted home-empty">소속된 팀원이 없어요.</p>
          ) : (
            <ul className="rows">
              {team.members.map((member) => {
                const isOwn = member.employee_no === myNo
                const isConfirming = confirmRemoveId === member.id
                return (
                  <li key={member.id} className="row provider-row">
                    <span>
                      <b>{member.name}</b> <span className="small muted">{member.employee_no}</span>
                      <span className="small muted policy-note">
                        {member.role === 'admin' ? '전체 관리자' : (member.position ?? '직위 없음')}
                        {!member.is_active && ' · 중지'}
                        {member.permissions.length > 0 && ` · 개인 추가 권한 ${member.permissions.length}개`}
                      </span>
                    </span>
                    {isOwn ? (
                      <span className="small muted">본인</span>
                    ) : isConfirming ? (
                      <span className="team-member-controls">
                        <span className="small muted">추가 권한 {member.permissions.length}개 해제</span>
                        <button type="button" disabled={isSending} onClick={() => setConfirmRemoveId(null)}>
                          취소
                        </button>
                        <button type="button" className="primary reject" disabled={isSending} onClick={() => removeMember(member)}>
                          제외 확인
                        </button>
                      </span>
                    ) : (
                      <span className="team-member-controls">
                        <select
                          aria-label={`${member.name} 직위`}
                          value={member.position_id ?? ''}
                          disabled={isSending}
                          onChange={(event) => updatePosition(member, event.target.value ? Number(event.target.value) : null)}
                        >
                          <option value="">직위 없음</option>
                          {positions.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                        <button type="button" disabled={isSending} aria-label={`${member.name} 팀에서 제외`} onClick={() => removeMember(member)}>
                          제외
                        </button>
                      </span>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        <div className="actions key-close">
          <button type="button" disabled={isSending} onClick={() => dialog.current?.close()}>
            닫기
          </button>
        </div>
      </div>
    </dialog>
  )
}

function TeamDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    if (!name.trim()) return setError('팀 이름을 입력해 주세요')
    void send(async () => {
      await consoleApi.createTeam(name.trim())
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="team-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="team-title">팀 등록</h2>
        <label>
          팀 이름
          <input autoFocus value={name} maxLength={100} onChange={(event) => setName(event.target.value)} />
          <span className="small muted">등록한 뒤에는 이름을 바꾸거나 팀을 지울 수 없어요. 월 예산은 $50로 시작해요.</span>
        </label>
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
            등록
          </button>
        </div>
      </form>
    </dialog>
  )
}
