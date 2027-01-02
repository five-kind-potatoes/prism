import { Download, Plus, Upload } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { consoleApi, type Team } from './consoleApi'
import { HrLock } from './HrLock'
import { ImportDialog } from './ImportDialog'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can, ifCan, isAdmin } from './login'
import { ORG_FORM, readOrgFile } from './orgFile'
import { MANY_TEAMS, OrgName, useOrgTree } from './OrgName'
import { PolicyLock } from './PolicyLock'
import { inTree, type Place } from './orgTree'

export const TEAM_PAGE = '조직/조직관리'

const load = async () => {
  // 직원 목록은 전체 관리자만 읽을 수 있다
  const [teams, accounts, keys] = await Promise.all([consoleApi.teams(), isAdmin() ? consoleApi.accounts() : [], ifCan('key.view', consoleApi.keys, [])])
  return teams.map((team) => ({
    ...team,
    // 퇴사하거나 사용을 중지한 직원은 세지 않는다
    people: accounts.filter((a) => a.team_id === team.id && a.is_active).length,
    // 지금 쓸 수 있는 키가 있는 서비스만 센다. 직원용 키는 서비스가 아니라 뺀다
    services: new Set(keys.filter((key) => key.team_id === team.id && key.employee === null && (key.status === '사용 중' || key.status === '교체됨')).map((key) => key.name)).size,
  }))
}

type Row = Team & { people: number; services: number }

/** 0은 흐리게 적어 사람이나 서비스가 있는 조직이 눈에 띄게 한다. 볼 권한이 없으면 null이다 */
const Count = ({ value, unit }: { value: number | null; unit: string }) => (value ? `${value.toLocaleString('ko-KR')}${unit}` : <span className="org-none">{value === null ? '-' : `0${unit}`}</span>)

/** 조직도와 팀 등록. 예산과 키는 팀마다 따로 정한다 */
export function TeamPage() {
  const loaded = useLoad(load)
  const { data } = loaded
  const [isOpen, setIsOpen] = useState(false)
  const [isImportOpen, setIsImportOpen] = useState(false)
  const [editing, setEditing] = useState<Team | null>(null)
  const { tree, shown, closed, toggle, toggleAll } = useOrgTree(data ?? [], (data?.length ?? 0) > MANY_TEAMS)
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          조직도 <span className="muted">{data?.length}</span>
        </h2>
        <span className="account-buttons">
          {isAdmin() && (
            <button disabled={!data} onClick={() => setIsImportOpen(true)}>
              <Upload size={16} aria-hidden /> 조직도 올리기
            </button>
          )}
          <button className="primary" onClick={() => setIsOpen(true)}>
            <Plus size={16} aria-hidden /> 팀 등록
          </button>
        </span>
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data?.length === 0 && <p className="muted home-empty">등록된 팀이 없어요.</p>}
      {tree.length > 0 && (
        <table className="usage-table org-table">
          <thead>
            <tr className="small muted">
              <th>
                조직
                {toggleAll}
              </th>
              <th>직원</th>
              <th>운영하는 서비스</th>
              {isAdmin() && (
                <th>
                  <span className="hidden-text">변경</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {shown.map((node) => {
              const { team, below } = node
              const sum = (of: (t: Row) => number) => [team, ...below].reduce((total, t) => total + of(t), 0)
              return (
                <tr key={team.id} className={below.length > 0 ? 'org-parent' : undefined}>
                  <th scope="row">
                    <OrgName node={node} isClosed={closed.has(team.id)} onToggle={() => toggle(team.id)}>
                      <span>
                        {team.name} {team.code && <span className="small muted org-code">{team.code}</span>}
                        {team.closed_at && <span className="tag">없어진 조직</span>}
                      </span>
                    </OrgName>
                  </th>
                  <td data-label="직원">
                    <Count value={isAdmin() ? sum((t) => t.people) : null} unit="명" />
                  </td>
                  <td data-label="운영하는 서비스">
                    <Count value={can('key.view', team.id) ? sum((t) => t.services) : null} unit="개" />
                  </td>
                  {isAdmin() && (
                    <td>
                      {team.closed_at ? (
                        <button aria-label={`${team.name} 지우기`} onClick={() => setEditing(team)}>
                          지우기
                        </button>
                      ) : team.hr_synced_at && team.is_parent_locked ? (
                        <HrLock at={team.hr_synced_at} />
                      ) : (
                        <button aria-label={`${team.name} 변경`} onClick={() => setEditing(team)}>
                          변경
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {editing && data && (
        <EditDialog
          team={editing}
          teams={data}
          onClose={() => {
            setEditing(null)
            loaded.retry()
          }}
        />
      )}
      {isImportOpen && data && (
        <OrgImportDialog
          teams={data}
          onClose={() => {
            setIsImportOpen(false)
            loaded.retry()
          }}
        />
      )}
      {isOpen && (
        <TeamDialog
          onClose={() => {
            setIsOpen(false)
            loaded.retry()
          }}
        />
      )}
    </section>
  )
}

/** 엑셀 조직도로 조직을 한 번에 등록하고 잇는다 */
function OrgImportDialog({ teams, onClose }: { teams: Team[]; onClose: () => void }) {
  const [before] = useState(teams) // 올린 뒤에도 올리기 전의 목록과 비교한다
  return (
    <ImportDialog
      title="조직도 올리기"
      doneTitle="조직도 등록 완료"
      unit="개"
      action="반영"
      accept=".xlsx,.csv,.tsv,.txt"
      fileKind="엑셀(.xlsx) 또는 CSV"
      read={readOrgFile}
      preview={consoleApi.previewOrgChart}
      upload={consoleApi.importOrgChart}
      sub={(result) => result.code}
      gone={{ ask: ({ length }) => `파일에 없는 ${length}개를 없어진 조직으로 표시`, note: '예산과 사용 기록은 남아요. 직원과 Prism 키도 그대로라서 옮길 것이 있는지 확인해 주세요.' }}
      note={(results) => {
        const others = before.filter((team) => !team.hr_synced_at && !results.some(({ name }) => name === team.name))
        return (
          <>
            {results.some((result) => result.needs_check) && <p className="notice warn">조직이 새로 생기거나 옮겨지거나 없어져요. 본부 예산은 자동으로 바뀌지 않으니 예산 파일도 다시 올려 주세요.</p>}
            {others.length > 0 && <p className="small muted">직접 등록해서 그대로 두는 조직: {others.map(({ name }) => name).join(', ')}</p>}
          </>
        )
      }}
      onClose={onClose}
    >
      <p className="muted">필수 항목: 조직 코드, 조직명, 위 조직 코드. 맨 위 조직은 위 조직 코드를 비워 둬요. 코드가 같으면 이름과 위 조직이 바뀌어요. 올린 조직은 파일로만 바꿀 수 있어요.</p>
      <p className="roster-form">
        <a href={ORG_FORM} download="조직도_서식.csv">
          <Download size={16} aria-hidden /> CSV 서식 다운로드
        </a>
        <span className="small muted">엑셀은 첫 번째 시트만 읽어요. 새 조직의 월 예산은 $50로 시작해요.</span>
      </p>
    </ImportDialog>
  )
}

/** 이름과 위 조직을 바꾸거나 지운다. 전체 관리자만 연다 */
function EditDialog({ team, teams, onClose }: { team: Team; teams: Place[]; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState(team.name)
  const [parent, setParent] = useState(team.parent_id ?? 0)
  const [isDeleting, setIsDeleting] = useState(team.closed_at !== null) // 없어진 조직은 지울 수만 있다
  // 인사 시스템에서 받은 조직은 위 조직만 바꾸고 사유를 남긴다
  const isSynced = team.hr_synced_at !== null
  // 전사 정책의 이동 범위 안에 있는 조직
  const choices = useLoad(() => (team.closed_at ? Promise.resolve([]) : consoleApi.parentChoices(team.id)))
  const canPick = (id: number | null) => id === team.parent_id || choices.data?.includes(id)
  const [why, setWhy] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const others = inTree(teams).filter((row) => canPick(row.team.id))
  function save(event: FormEvent) {
    event.preventDefault()
    if (!isDeleting && !name.trim()) return setError('이름을 입력해 주세요')
    if (!isDeleting && isSynced && !why.trim()) return setError('사유를 입력해 주세요')
    void send(async () => {
      if (isDeleting) await consoleApi.deleteTeam(team.id)
      else {
        if (name.trim() !== team.name) await consoleApi.renameTeam(team.id, name.trim())
        if (parent !== (team.parent_id ?? 0)) await consoleApi.setParent(team.id, parent || null, isSynced ? why.trim() : undefined)
      }
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="edit-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="edit-title">{isDeleting ? `${team.name}을(를) 지울까요?` : `${team.name} 변경`}</h2>
        {isDeleting ? (
          <p className="muted">지우면 되돌릴 수 없어요. 아래 조직, 직원, Prism 키, 사용 기록이 하나라도 있으면 지워지지 않아요.</p>
        ) : (
          <>
            {!isSynced && (
              <label>
                이름
                <input autoFocus value={name} maxLength={100} onChange={(event) => setName(event.target.value)} />
              </label>
            )}
            <label>
              위 조직
              <select value={parent} disabled={team.is_parent_locked || !choices.data} onChange={(event) => setParent(Number(event.target.value))}>
                {canPick(null) && <option value={0}>없음 (맨 위)</option>}
                {others.map(({ team: t, depth }) => (
                  <option key={t.id} value={t.id}>
                    {'\u3000'.repeat(depth)}
                    {t.name}
                  </option>
                ))}
              </select>
              {team.is_parent_locked ? <PolicyLock kind="org" /> : <span className="small muted">이번 달에 쓴 금액도 새 위 조직의 합계로 옮겨져요. 팀에 정한 예산은 그대로예요.</span>}
            </label>
            {isSynced ? (
              <label>
                사유
                <input required maxLength={100} value={why} onChange={(event) => setWhy(event.target.value)} />
                <span className="small muted">인사 시스템에서 받은 조직이라 사유를 남겨요.</span>
              </label>
            ) : (
              <button type="button" className="link over org-delete" onClick={() => (setIsDeleting(true), setError(''))}>
                조직 지우기
              </button>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className={isDeleting ? 'reject' : 'primary'} disabled={isSending}>
            {isDeleting ? '지우기' : '저장'}
          </button>
        </div>
      </form>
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
          <span className="small muted">월 예산은 $50로 시작해요.</span>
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
