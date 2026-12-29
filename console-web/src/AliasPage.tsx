import { Pencil, Plus, Trash2 } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { teamOf } from './aiExample'
import { type Alias, MODEL_NAMES, providerOf, teamsOf } from './policyExample'
import { aliasUsers, removeAlias, saveAlias, store } from './policyStore'
import { PolicyUsers } from './PolicyUsers'
import type { Login } from './tempLogin'

/** 서비스가 부르는 이름과 연결된 모델. 정책관리의 AI 호출에서 불러다 쓴다 */
export function AliasPage({ login }: { login: Login }) {
  const ownTeam = teamOf(login)
  const [open, setOpen] = useState<{ alias?: Alias; isDelete?: boolean } | null>(null)
  const policies = store.applied.policies.filter((policy) => !ownTeam || teamsOf(policy).includes(ownTeam))
  const close = () => setOpen(null)
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          모델 별칭 <span className="muted">{store.aliases.length}</span>
        </h2>
        {!ownTeam && (
          <button className="primary" onClick={() => setOpen({})}>
            <Plus size={16} aria-hidden /> 별칭 추가
          </button>
        )}
      </div>
      <p className="muted">서비스는 모델 이름 대신 별칭으로 요청해요. 연결 모델을 바꾸면 서비스 코드를 고치지 않아도 다음 요청부터 바뀌어요.</p>
      <div className="alias-table">
        <div className="small muted" aria-hidden>
          <span>별칭</span>
          <span>연결 모델</span>
          <span>사용하는 정책</span>
        </div>
        <ul>
          {store.aliases.map((alias) => (
            <li key={alias.name}>
              <b>{alias.name}</b>
              <span>
                {alias.model} <span className="small muted">{providerOf(alias.model)}</span>
              </span>
              <PolicyUsers policies={policies.filter(({ models }) => models[alias.name])} />
              {!ownTeam && (
                <span className="guard-edit">
                  <button className="icon" aria-label={`${alias.name} 수정`} title="연결 모델 바꾸기" onClick={() => setOpen({ alias })}>
                    <Pencil size={16} aria-hidden />
                  </button>
                  <button className="icon" aria-label={`${alias.name} 삭제`} title="삭제" onClick={() => setOpen({ alias, isDelete: true })}>
                    <Trash2 size={16} aria-hidden />
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      </div>
      {open && !open.isDelete && <AliasDialog alias={open.alias} onClose={close} />}
      {open?.alias && open.isDelete && <DeleteAlias alias={open.alias} onClose={close} />}
    </section>
  )
}

/** 별칭은 서비스 코드에 적혀 있어서, 만든 뒤에는 이름을 바꾸지 않고 연결 모델만 바꾼다 */
function AliasDialog({ alias, onClose }: { alias?: Alias; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState(alias?.name ?? '')
  const [model, setModel] = useState(alias?.model ?? MODEL_NAMES[0])
  const [error, setError] = useState('')
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const users = alias ? aliasUsers(alias.name).filter(({ isOn }) => isOn) : []

  function save(event: FormEvent) {
    event.preventDefault()
    if (!/^[A-Za-z0-9._-]+$/.test(name)) return setError('별칭은 영문, 숫자, 점, 밑줄, 하이픈으로 입력해 주세요')
    if (!alias && store.aliases.some((other) => other.name === name)) return setError('같은 별칭이 있어요')
    if (!saveAlias({ name, model })) return setError('브라우저에 저장하지 못했어요. 새로고침하면 사라져요')
    dialog.current?.close()
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="alias-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="alias-title">{alias ? `${alias.name} 연결 모델` : '별칭 추가'}</h2>
        {!alias && (
          <label>
            별칭
            <input value={name} maxLength={100} placeholder="예: prism-contract" onChange={(event) => setName(event.target.value.trim())} />
            <span className="small muted">서비스 코드에 적는 이름이라 나중에 바꿀 수 없어요.</span>
          </label>
        )}
        <label>
          연결 모델
          <select value={model} onChange={(event) => setModel(event.target.value)}>
            {MODEL_NAMES.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </label>
        {users.length > 0 && <p className="notice warn">저장하면 사용 중인 정책에 바로 반영돼요: {users.map((policy) => policy.name).join(', ')}</p>}
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary">
            {alias ? '저장' : '추가'}
          </button>
        </div>
      </form>
    </dialog>
  )
}

/** 정책이 쓰는 별칭을 지우면 그 별칭으로 오는 요청이 모두 거절되므로, 정책에서 먼저 빼게 한다 */
function DeleteAlias({ alias, onClose }: { alias: Alias; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const users = aliasUsers(alias.name)
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="alias-delete-title">
      <h2 id="alias-delete-title">{alias.name} 별칭을 삭제할까요?</h2>
      {users.length > 0 ? (
        <p className="notice warn policy-warn">정책이 쓰고 있어서 삭제할 수 없어요. 먼저 정책에서 빼 주세요: {users.map((policy) => policy.name).join(', ')}</p>
      ) : (
        <p className="muted policy-warn">이 별칭으로 보내는 서비스가 있으면 요청이 거절돼요.</p>
      )}
      <div className="actions">
        <button autoFocus onClick={() => dialog.current?.close()}>
          취소
        </button>
        <button
          className="reject"
          disabled={users.length > 0}
          onClick={() => {
            removeAlias(alias.name)
            dialog.current?.close()
          }}
        >
          삭제
        </button>
      </div>
    </dialog>
  )
}
