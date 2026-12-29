import { X } from 'lucide-react'
import { LoadButton } from './LoadDialog'
import { pageLink } from './menu'
import { type GuardAction, GUARD_ACTIONS, type Guards } from './policyExample'
import { allGuardrails } from './policyStore'

export const GUARDRAIL_PAGE = '보안/가드레일'

/** 정책이 쓰는 가드레일. 보안 > 가드레일에 있는 항목을 골라 불러오고, 찾았을 때의 처리를 정책마다 정한다 */
export function PolicyGuardrails({ guards, canEdit, onChange }: { guards: Guards; canEdit: boolean; onChange: (guards: Guards) => void }) {
  const guardrails = allGuardrails()
  const loaded = guardrails.filter(({ id }) => guards[id])
  const rest = guardrails.filter(({ id }) => !guards[id])

  /** 늘 가드레일 목록의 순서로 담는다. 순서만 달라져도 바뀐 것으로 보이지 않게 한다 */
  function save(next: Guards) {
    onChange(Object.fromEntries(guardrails.flatMap(({ id }) => (next[id] ? [[id, next[id]]] : []))))
  }
  return (
    <>
      <p className="muted">
        <a href={pageLink(GUARDRAIL_PAGE)}>가드레일</a>에서 불러온 항목을 검사해요. 검사하지 못한 요청은 모델에 보내지 않아요.
      </p>
      {loaded.length === 0 ? (
        <p className="notice warn policy-empty">불러온 가드레일이 없어요. 이 정책은 질문을 검사하지 않고 모델에 보내요.</p>
      ) : (
        <ul className="policy-list">
          {loaded.map(({ id, name, example, own }) => (
            <li key={id} className="policy-guard">
              <span>
                {name}
                <span className="small muted policy-note">{own ? '금지어' : '예'}: {example}</span>
              </span>
              <select aria-label={`${name} 처리`} value={guards[id]} onChange={(event) => save({ ...guards, [id]: event.target.value as GuardAction })}>
                {Object.entries(GUARD_ACTIONS).map(([action, label]) => (
                  <option key={action} value={action}>
                    {label}
                  </option>
                ))}
              </select>
              {canEdit && (
                <button type="button" className="icon" aria-label={`${name} 빼기`} title="빼기" onClick={() => save({ ...guards, [id]: undefined })}>
                  <X size={16} aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && rest.length > 0 && (
        <LoadButton
          title="가드레일 불러오기"
          items={rest.map(({ id, name, example, action, own }) => ({ id, name, note: `${own ? '금지어' : '예'}: ${example} · 기본 처리 ${GUARD_ACTIONS[action]}` }))}
          onLoad={(ids) => save({ ...guards, ...Object.fromEntries(rest.filter(({ id }) => ids.includes(id)).map(({ id, action }) => [id, action])) })}
        />
      )}
    </>
  )
}
