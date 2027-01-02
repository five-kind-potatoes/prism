import { useEffect, useRef } from 'react'
import { consoleApi, type Team } from './consoleApi'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { TeamTree } from './TeamTree'

/** 직원이 Claude Code와 Codex를 로그인으로 쓸 수 있는 팀을 정하는 창. 누를 때마다 바로 저장한다 */
export function ToolLoginTeams({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const loaded = useLoad(consoleApi.teams)
  const { isSending, error, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const teams = (loaded.data ?? []).filter(({ id, closed_at }) => can('key.edit', id) && !closed_at)
  const change = (team: Team, isOn: boolean) =>
    void send(async () => {
      await consoleApi.setToolLogin(team.id, isOn)
      loaded.retry()
    })
  return (
    <dialog ref={dialog} className="permission-dialog" onClose={onClose} aria-labelledby="tool-login-title">
      <div className="dialog-body">
        <h2 id="tool-login-title">개발 도구 로그인</h2>
        <p className="muted">고른 팀의 직원은 Prism 키 없이 회사 계정으로 로그인해 Claude Code와 Codex를 써요. 비용은 팀 예산과 직원 한도에서 나가요.</p>
        {(!loaded.data || loaded.error) && <Waiting {...loaded} />}
        {loaded.data && (
          <div className="role-teams tool-login-teams" role="group" aria-label="로그인으로 쓸 수 있는 팀">
            <TeamTree
              teams={teams}
              pickedIds={teams.filter((team) => team.allows_tool_login).map(({ id }) => id)}
              row={(team) => (
                <label className="check">
                  <input type="checkbox" disabled={isSending} checked={team.allows_tool_login} onChange={(event) => change(team, event.target.checked)} />
                  {team.name}
                </label>
              )}
            />
          </div>
        )}
        <p className="small muted">누르면 바로 저장돼요. 아래 조직은 따로 골라야 하고, 끄면 다음 요청부터 막혀요. 발급한 Prism 키는 그대로 동작해요.</p>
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
