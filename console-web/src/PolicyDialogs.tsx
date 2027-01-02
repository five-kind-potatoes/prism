import { type FormEvent, useState } from 'react'
import { consoleApi, type SavedPolicy, type Team } from './consoleApi'
import { Dialog } from './GuardDialogs'
import { useSend } from './KeyPage'
import { pageLink } from './menu'
import { EVERYONE, POLICY_PAGE, targetOf } from './policyText'
import { TeamButton } from './TeamPicker'

/** 정책을 적용할 부서를 찾는 단추. 가장 작은 단위가 팀이라 직원은 고르지 않는다 */
export function TargetButton({ teams, value, disabled, onPick }: { teams: Team[]; value: number | null; disabled?: boolean; onPick: (id: number | null) => void }) {
  const team = teams.find(({ id }) => id === value)
  return <TeamButton label="적용 대상" all={EVERYONE} teams={teams} picked={team ? { name: team.name, names: [team.name] } : null} disabled={disabled} onPick={(_, id) => onPick(id)} />
}

export const Failure = ({ error }: { error: string }) =>
  error && (
    <p role="alert" className="notice danger">
      {error}
    </p>
  )

/** 이름과 대상만 정해 꺼진 채로 만들고, 나머지는 설정 화면에서 정한다 */
export function AddDialog({ teams, onClose }: { teams: Team[]; onClose: () => void }) {
  const [name, setName] = useState('')
  const [target, setTarget] = useState<number | null>(null)
  const { isSending, error, setError, send } = useSend()
  function add(event: FormEvent) {
    event.preventDefault()
    if (!name.trim()) return setError('이름 입력 필요')
    void send(async () => {
      const { id } = await consoleApi.createPolicy({ name: name.trim(), team_id: target, is_first: false, guard_mode: 'follow', guardrail_ids: [], alias_mode: 'follow', aliases: [] })
      location.assign(pageLink(POLICY_PAGE, id))
    })
  }
  return (
    <Dialog title="정책 추가" onClose={onClose}>
      <form className="rail-form" onSubmit={add} onChange={() => setError('')}>
        <label>
          정책 이름
          <input autoFocus maxLength={20} value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label>
          적용 대상
          <TargetButton teams={teams} value={target} onPick={setTarget} />
        </label>
        <Failure error={error} />
        <div className="security-actions">
          <button type="button" onClick={onClose}>
            취소
          </button>
          <button className="primary" disabled={isSending}>
            추가
          </button>
        </div>
      </form>
    </Dialog>
  )
}

/** 켜면 같은 대상에 켜져 있던 정책이 꺼지므로 먼저 알린다 */
export function SwitchDialog({ policy, policies, onClose, onDone }: { policy: SavedPolicy; policies: SavedPolicy[]; onClose: () => void; onDone: (message: string) => void }) {
  const [why, setWhy] = useState('')
  const { isSending, error, setError, send } = useSend()
  const verb = policy.is_on ? '끄기' : '켜기'
  const old = policies.find((p) => p.is_on && !p.is_base && p.id !== policy.id && p.team_id === policy.team_id)
  function change(event: FormEvent) {
    event.preventDefault()
    if (!why.trim()) return setError('사유 입력 필요')
    void send(async () => {
      await consoleApi.switchPolicy(policy, !policy.is_on, why.trim())
      onDone(`${policy.name} ${verb} 완료`)
    })
  }
  return (
    <Dialog title={`${policy.name} ${verb}`} onClose={onClose}>
      <form className="rail-form" onSubmit={change}>
        <div className="rail-warn">
          <p>적용 대상: {targetOf(policy)}</p>
          {!policy.is_on && old && <p>사용 중인 "{old.name}" 꺼짐</p>}
        </div>
        <label>
          사유
          <input
            autoFocus
            maxLength={100}
            value={why}
            onChange={(event) => {
              setError('')
              setWhy(event.target.value)
            }}
          />
        </label>
        <Failure error={error} />
        <div className="security-actions">
          <button type="button" onClick={onClose}>
            취소
          </button>
          <button className="primary" disabled={isSending}>
            {verb}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

/** 무엇을 바꾸는지 보여 주고 사유를 받은 뒤 적용한다 */
export function ApplyDialog({ policy, verb = '적용', changes, warnings, onClose, onApply }: { policy: string; verb?: string; changes: string[]; warnings: string[]; onClose: () => void; onApply: (reason: string) => Promise<void> }) {
  const [why, setWhy] = useState('')
  const { isSending, error, setError, send } = useSend()
  return (
    <Dialog title={`${policy} ${verb}`} onClose={onClose}>
      <form
        className="rail-form"
        onSubmit={(event) => {
          event.preventDefault()
          if (!why.trim()) return setError('사유 입력 필요')
          void send(() => onApply(why.trim()))
        }}
      >
        <div className="rail-warn">
          <p>변경: {changes.join(', ')}</p>
          {warnings.map((text) => (
            <p key={text}>{text}</p>
          ))}
        </div>
        <label>
          사유
          <input
            autoFocus
            maxLength={100}
            value={why}
            onChange={(event) => {
              setError('')
              setWhy(event.target.value)
            }}
          />
        </label>
        <Failure error={error} />
        <div className="security-actions">
          <button type="button" onClick={onClose}>
            취소
          </button>
          <button className="primary" disabled={isSending}>
            {verb}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
