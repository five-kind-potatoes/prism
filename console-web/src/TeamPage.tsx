import { Building2, ChevronRight, Download, Folder, Plus, Upload, Users } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { BUDGET_PAGE } from './BudgetPage'
import { consoleApi, type Team } from './consoleApi'
import { ImportDialog } from './ImportDialog'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can, ifCan, isAdmin } from './login'
import { pageLink } from './menu'
import { ORG_FORM, readOrgFile } from './orgFile'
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
  const [editing, setEditing] = useState<Place | null>(null)
  /** 접은 조직의 번호. 처음에는 모두 펴 둔다 */
  const [closed, setClosed] = useState<ReadonlySet<number>>(new Set())
  const tree = inTree(data ?? [])
  // 모두 접어도 맨 위 조직의 바로 아래(본부)까지는 보이게 한다
  const parents = tree.filter(({ below, depth }) => below.length > 0 && depth > 0).map(({ team }) => team.id)
  const hidden = new Set(tree.filter(({ team }) => closed.has(team.id)).flatMap(({ below }) => below.map(({ id }) => id)))
  const shown = tree.filter(({ team }) => !hidden.has(team.id))
  function toggle(id: number) {
    const next = new Set(closed)
    if (!next.delete(id)) next.add(id)
    setClosed(next)
  }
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
      <p className="muted">
        팀마다 예산과 Prism 키를 따로 정해요. 본부도 팀으로 등록하고, 팀의 위 조직으로 골라요. 본부의 숫자는 아래 조직을 모두 합친 값이에요. 예산은 <a href={pageLink(BUDGET_PAGE)}>예산 배분</a>에서 바꿔요.
      </p>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data?.length === 0 && <p className="muted home-empty">등록된 팀이 없어요.</p>}
      {tree.length > 0 && (
        <table className="usage-table org-table">
          <thead>
            <tr className="small muted">
              <th>
                조직
                {parents.length > 0 && (
                  <button className="link" onClick={() => setClosed(new Set(closed.size > 0 ? [] : parents))}>
                    {closed.size > 0 ? '모두 펼치기' : '모두 접기'}
                  </button>
                )}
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
            {shown.map(({ team, depth, below, rails }) => {
              const isClosed = closed.has(team.id)
              const Icon = depth === 0 && below.length > 0 ? Building2 : below.length > 0 ? Folder : Users
              const sum = (of: (t: Row) => number) => [team, ...below].reduce((total, t) => total + of(t), 0)
              return (
                <tr key={team.id} className={below.length > 0 ? 'org-parent' : undefined}>
                  <th scope="row">
                    <div className="org-name">
                      {rails.slice(1).map((isOn, i) => (
                        <i key={i} className={`org-rail ${isOn ? 'on' : ''} ${i === depth - 1 ? 'turn' : ''}`} aria-hidden />
                      ))}
                      {below.length > 0 ? (
                        <button className="icon" aria-expanded={!isClosed} aria-label={`${team.name} 아래 조직 ${isClosed ? '펼치기' : '접기'}`} onClick={() => toggle(team.id)}>
                          <ChevronRight size={16} aria-hidden />
                        </button>
                      ) : (
                        <i className="org-leaf" aria-hidden />
                      )}
                      <Icon size={16} aria-hidden />
                      <span>{team.name}</span>
                      {below.length > 0 && (
                        <span className="tag" title={`아래 조직 ${below.length}개`}>
                          {below.length}
                        </span>
                      )}
                    </div>
                  </th>
                  <td data-label="직원">
                    <Count value={isAdmin() ? sum((t) => t.people) : null} unit="명" />
                  </td>
                  <td data-label="운영하는 서비스">
                    <Count value={can('key.view', team.id) ? sum((t) => t.services) : null} unit="개" />
                  </td>
                  {isAdmin() && (
                    <td>
                      <button aria-label={`${team.name} 변경`} onClick={() => setEditing(team)}>
                        변경
                      </button>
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
function OrgImportDialog({ teams, onClose }: { teams: Place[]; onClose: () => void }) {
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
      note={(results) => {
        const others = before.filter((team) => !results.some(({ name }) => name === team.name))
        return others.length > 0 && <p className="small muted">파일에 없어 그대로 두는 조직: {others.map(({ name }) => name).join(', ')}</p>
      }}
      onClose={onClose}
    >
      <p className="muted">필수 항목: 조직명, 위 조직. 맨 위 조직은 위 조직을 비워 둬요. 이미 있는 조직은 위 조직만 바뀌어요.</p>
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
function EditDialog({ team, teams, onClose }: { team: Place; teams: Place[]; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState(team.name)
  const [parent, setParent] = useState(team.parent_id ?? 0)
  const [isDeleting, setIsDeleting] = useState(false)
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  // 자신과 아래 조직은 고를 수 없다. 서버도 막는다
  const tree = inTree(teams)
  const at = tree.findIndex((row) => row.team.id === team.id)
  const next = tree.findIndex((row, i) => i > at && row.depth <= tree[at].depth)
  const others = [...tree.slice(0, at), ...(next < 0 ? [] : tree.slice(next))]
  function save(event: FormEvent) {
    event.preventDefault()
    if (!isDeleting && !name.trim()) return setError('이름을 입력해 주세요')
    void send(async () => {
      if (isDeleting) await consoleApi.deleteTeam(team.id)
      else {
        if (name.trim() !== team.name) await consoleApi.renameTeam(team.id, name.trim())
        if (parent !== (team.parent_id ?? 0)) await consoleApi.setParent(team.id, parent || null)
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
            <label>
              이름
              <input autoFocus value={name} maxLength={100} onChange={(event) => setName(event.target.value)} />
            </label>
            <label>
              위 조직
              <select value={parent} onChange={(event) => setParent(Number(event.target.value))}>
                <option value={0}>없음 (맨 위)</option>
                {others.map(({ team: t, depth }) => (
                  <option key={t.id} value={t.id}>
                    {'\u3000'.repeat(depth)}
                    {t.name}
                  </option>
                ))}
              </select>
              <span className="small muted">이번 달에 쓴 금액도 새 위 조직의 합계로 옮겨져요. 팀에 정한 예산은 그대로예요.</span>
            </label>
            <button type="button" className="link over org-delete" onClick={() => (setIsDeleting(true), setError(''))}>
              조직 지우기
            </button>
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
