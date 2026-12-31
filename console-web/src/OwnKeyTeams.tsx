import { useEffect, useRef } from 'react'
import { consoleApi, type Team } from './consoleApi'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { inTree } from './orgTree'

/** 직원이 챗봇 화면에서 본인 키를 직접 발급할 수 있는 팀을 정하는 창. 누를 때마다 바로 저장한다 */
export function OwnKeyTeams({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const loaded = useLoad(consoleApi.teams)
  const { isSending, error, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const teams = (loaded.data ?? []).filter(({ id, closed_at }) => can('key.edit', id) && !closed_at)
  const change = (team: Team, isOn: boolean) =>
    void send(async () => {
      await consoleApi.setOwnKeys(team.id, isOn)
      loaded.retry()
    })
  return (
    <dialog ref={dialog} className="permission-dialog" onClose={onClose} aria-labelledby="own-keys-title">
      <div className="dialog-body">
        <h2 id="own-keys-title">직원 직접 발급</h2>
        <p className="muted">고른 팀의 직원은 챗봇 화면의 "개발 도구 연결"에서 본인 키를 직접 발급하고 교체해요. 모든 모델 별칭을 쓸 수 있고, 비용은 팀 예산과 직원 한도에서 나가요.</p>
        {(!loaded.data || loaded.error) && <Waiting {...loaded} />}
        {loaded.data && (
          <div className="role-teams own-key-teams" role="group" aria-label="직접 발급할 수 있는 팀">
            {inTree(teams).map(({ team, depth }) => (
              <label key={team.id} className="check" style={{ paddingLeft: depth * 20 }}>
                <input type="checkbox" disabled={isSending} checked={team.allows_own_keys} onChange={(event) => change(team, event.target.checked)} />
                {team.name}
              </label>
            ))}
          </div>
        )}
        <p className="small muted">누르면 바로 저장돼요. 아래 조직은 따로 골라야 하고, 꺼도 이미 발급한 키는 계속 동작해요. 막으려면 목록에서 폐기해 주세요.</p>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions key-close">
          <button className="primary" onClick={() => dialog.current?.close()}>
            닫기
          </button>
        </div>
      </div>
    </dialog>
  )
}
