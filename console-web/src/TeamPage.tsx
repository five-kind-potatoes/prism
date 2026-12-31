import { Plus } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { BUDGET_PAGE } from './BudgetPage'
import { consoleApi } from './consoleApi'
import { exactTime } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can, ifCan } from './login'
import { pageLink } from './menu'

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
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          팀 <span className="muted">{data?.length}</span>
        </h2>
        <button className="primary" onClick={() => setIsOpen(true)}>
          <Plus size={16} aria-hidden /> 팀 등록
        </button>
      </div>
      <p className="muted">
        팀마다 예산과 Prism 키를 따로 정해요. 예산은 <a href={pageLink(BUDGET_PAGE)}>예산 배분</a>에서 바꿔요.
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
            </tr>
          </thead>
          <tbody>
            {data.map((team) => (
              <tr key={team.id}>
                <th scope="row">{team.name}</th>
                <td data-label="키를 쓰는 서비스">{can('key.view', team.id) ? `${team.services}개` : '-'}</td>
                <td data-label="이번 달 요청">{can('budget.view', team.id) ? `${team.requests.toLocaleString('ko-KR')}건` : '-'}</td>
                <td data-label="등록일">{exactTime(team.created_at).slice(0, 10)}</td>
              </tr>
            ))}
          </tbody>
        </table>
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
