import { Download, Plus, Upload } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { BUDGET_PAGE } from './BudgetPage'
import { consoleApi } from './consoleApi'
import { exactTime } from './format'
import { ImportDialog } from './ImportDialog'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can, ifCan, isAdmin } from './login'
import { pageLink } from './menu'
import { ORG_FORM, readOrgFile } from './orgFile'
import { inTree, type Place } from './orgTree'

export const TEAM_PAGE = '조직/조직관리'

const load = async () => {
  const [teams, usage, keys] = await Promise.all([consoleApi.teams(), ifCan('budget.view', consoleApi.usage, []), ifCan('key.view', consoleApi.keys, [])])
  return teams.map((team) => ({
    ...team,
    requests: usage.find((u) => u.team_id === team.id)?.requests ?? 0,
    services: new Set(keys.filter((key) => key.team_id === team.id && (key.status === '사용 중' || key.status === '교체됨')).map((key) => key.name)).size,
  }))
}

/** 팀 목록과 등록. 예산과 키는 팀마다 따로 정한다 */
export function TeamPage() {
  const loaded = useLoad(load)
  const { data } = loaded
  const [isOpen, setIsOpen] = useState(false)
  const [isImportOpen, setIsImportOpen] = useState(false)
  const [moving, setMoving] = useState<Place | null>(null)
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          팀 <span className="muted">{data?.length}</span>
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
        팀마다 예산과 Prism 키를 따로 정해요. 본부가 있으면 본부도 팀으로 등록하고, 팀의 위 조직으로 골라요. 예산은 <a href={pageLink(BUDGET_PAGE)}>예산 배분</a>에서 바꿔요.
      </p>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data?.length === 0 && <p className="muted home-empty">등록된 팀이 없어요.</p>}
      {data && data.length > 0 && (
        <table className="usage-table">
          <thead>
            <tr className="small muted">
              <th>팀</th>
              <th>키를 쓰는 서비스</th>
              <th>이번 달 요청</th>
              <th>등록일</th>
              {isAdmin() && <th>위 조직</th>}
            </tr>
          </thead>
          <tbody>
            {inTree(data).map(({ team, depth }) => (
              <tr key={team.id}>
                <th scope="row" style={{ paddingLeft: depth * 24 }}>
                  {depth > 0 && <span className="muted" aria-hidden>└ </span>}
                  {team.name}
                </th>
                <td data-label="키를 쓰는 서비스">{can('key.view', team.id) ? `${team.services}개` : '-'}</td>
                <td data-label="이번 달 요청">{can('budget.view', team.id) ? `${team.requests.toLocaleString('ko-KR')}건` : '-'}</td>
                <td data-label="등록일">{exactTime(team.created_at).slice(0, 10)}</td>
                {isAdmin() && (
                  <td data-label="위 조직">
                    {data.find(({ id }) => id === team.parent_id)?.name ?? '없음'}{' '}
                    <button aria-label={`${team.name} 위 조직 변경`} onClick={() => setMoving(team)}>
                      변경
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {moving && data && (
        <ParentDialog
          team={moving}
          teams={data}
          onClose={() => {
            setMoving(null)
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

function ParentDialog({ team, teams, onClose }: { team: Place; teams: Place[]; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [parent, setParent] = useState(team.parent_id ?? 0)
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
    void send(async () => {
      await consoleApi.setParent(team.id, parent || null)
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="parent-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="parent-title">{team.name} 위 조직</h2>
        <label>
          위 조직
          <select autoFocus value={parent} onChange={(event) => setParent(Number(event.target.value))}>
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
