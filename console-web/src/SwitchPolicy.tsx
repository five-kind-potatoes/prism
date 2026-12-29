import { useEffect, useRef } from 'react'
import { problemOf } from './PolicyPage'
import { EVERYONE, type Policy } from './policyExample'
import { insteadOf, replacedBy, switchPolicy } from './policyStore'

/** 목록에서 정책을 켜거나 끄기 전에, 어느 팀의 정책이 어떻게 바뀌는지 알려 주고 묻는다. policy는 목록에 보이는 값이다 */
export function SwitchPolicy({ policy, onClose }: { policy: Policy; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const isOn = !policy.isOn
  const problem = isOn ? problemOf({ ...policy, isOn }) : ''
  const old = replacedBy({ ...policy, isOn })
  const next = insteadOf(policy)
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="switch-title">
      <h2 id="switch-title">
        "{policy.name}" 정책을 {isOn ? '사용할까요' : '끌까요'}?
      </h2>
      <p className="muted policy-warn">
        {isOn && (policy.target === EVERYONE ? '따로 정한 정책이 없는 모든 팀에 바로 적용돼요.' : `${policy.target}에 바로 적용돼요.`)}
        {next && `${policy.target}에 대신 적용되는 정책: ${next.name}`}
      </p>
      {old && <p className="notice warn policy-warn">지금 사용 중인 "{old.name}" 정책은 꺼져요.</p>}
      {isOn && Object.keys(policy.guards).length === 0 && <p className="notice warn policy-warn">가드레일이 없어서 개인정보를 검사하지 않아요.</p>}
      {problem && <p className="notice warn policy-warn">{problem}. 정책을 열어 고친 뒤 사용해 주세요.</p>}
      <div className="actions">
        <button autoFocus onClick={() => dialog.current?.close()}>
          취소
        </button>
        <button
          className="primary"
          disabled={problem !== ''}
          onClick={() => {
            switchPolicy(policy.id, isOn)
            dialog.current?.close()
          }}
        >
          {isOn ? '사용' : '끄기'}
        </button>
      </div>
    </dialog>
  )
}
