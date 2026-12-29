import { ArrowDown, ArrowUp, X } from 'lucide-react'
import { LoadButton } from './LoadDialog'
import { pageLink } from './menu'
import { backupsOf, MODEL_NAMES, type Policy } from './policyExample'
import { store } from './policyStore'

export const ALIAS_PAGE = 'AI 모델관리/모델 별칭'

/** 정책에서 쓸 수 있는 별칭. AI 모델관리 > 모델 별칭에 있는 것을 불러오고, 예비 모델과 모델 이름 표시만 정책마다 정한다 */
export function PolicyModels({ policy, canEdit, onChange }: { policy: Policy; canEdit: boolean; onChange: (more: Partial<Policy>) => void }) {
  const { models } = policy
  const loaded = store.aliases.filter(({ name }) => models[name])
  const rest = store.aliases.filter(({ name }) => !models[name])

  /** 늘 별칭 목록의 순서로 담는다. 순서만 달라져도 바뀐 것으로 보이지 않게 한다 */
  function save(next: Record<string, string[] | undefined>) {
    onChange({ models: Object.fromEntries(store.aliases.flatMap(({ name }) => (next[name] ? [[name, next[name]]] : []))) })
  }
  return (
    <>
      <p className="muted">
        <a href={pageLink(ALIAS_PAGE)}>모델 별칭</a>에서 불러온 별칭만 이 정책에서 쓸 수 있어요. 불러오지 않은 별칭으로 온 요청은 거절해요.
      </p>
      {loaded.length === 0 && <p className="notice warn policy-empty">불러온 별칭이 없어요. 이대로는 모든 요청이 거절돼요.</p>}
      {loaded.map((alias) => {
        const backups = backupsOf(policy, alias)
        const set = (next: string[]) => save({ ...models, [alias.name]: next })
        const swapUp = (i: number) => set(backups.map((name, n) => (n === i - 1 ? backups[i] : n === i ? backups[i - 1] : name)))
        const others = MODEL_NAMES.filter((name) => name !== alias.model && !backups.includes(name))
        return (
          <div key={alias.name} className="policy-route">
            <div className="row">
              <h3>{alias.name}</h3>
              {canEdit && (
                <span className="policy-tools">
                  <button type="button" className="icon" aria-label={`${alias.name} 빼기`} title="별칭 빼기" onClick={() => save({ ...models, [alias.name]: undefined })}>
                    <X size={16} aria-hidden />
                  </button>
                </span>
              )}
            </div>
            <ol className="policy-list">
              <li>
                {alias.model}
                <span className="small muted policy-note">연결 모델</span>
              </li>
              {backups.map((name, i) => (
                <li key={name} className="row">
                  <span>
                    {name}
                    <span className="small muted policy-note">예비 {i + 1}</span>
                  </span>
                  {canEdit && (
                    <span className="policy-tools">
                      {backups.length > 1 && (
                        <>
                          <button type="button" className="icon" aria-label={`${name} 위로`} title="위로" disabled={i === 0} onClick={() => swapUp(i)}>
                            <ArrowUp size={16} aria-hidden />
                          </button>
                          <button type="button" className="icon" aria-label={`${name} 아래로`} title="아래로" disabled={i === backups.length - 1} onClick={() => swapUp(i + 1)}>
                            <ArrowDown size={16} aria-hidden />
                          </button>
                        </>
                      )}
                      <button type="button" className="icon" aria-label={`${name} 예비에서 빼기`} title="예비 모델 빼기" onClick={() => set(backups.filter((other) => other !== name))}>
                        <X size={16} aria-hidden />
                      </button>
                    </span>
                  )}
                </li>
              ))}
            </ol>
            {canEdit && others.length > 0 && (
              <select aria-label={`${alias.name} 예비 모델 추가`} value="" onChange={(event) => set([...backups, event.target.value])}>
                <option value="">예비 모델 추가</option>
                {others.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            )}
          </div>
        )
      })}
      {canEdit && rest.length > 0 && (
        <LoadButton
          title="별칭 불러오기"
          items={rest.map(({ name, model }) => ({ id: name, name, note: `연결 모델 ${model}` }))}
          onLoad={(names) => save({ ...models, ...Object.fromEntries(names.map((name) => [name, []])) })}
        />
      )}
      <div className="policy-if policy-show">
        <label>
          <input type="checkbox" checked={policy.showModel} onChange={(event) => onChange({ showModel: event.target.checked })} />
          <span>
            직원에게 답한 모델 이름 보이기
            <span className="small muted policy-note">예비 모델이 대신 답했을 때도 그 이름을 보여 줘요.</span>
          </span>
        </label>
      </div>
    </>
  )
}
