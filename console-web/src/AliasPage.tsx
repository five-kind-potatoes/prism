import { ArrowDown, ArrowUp, Pencil, Plus, Trash2, X } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { type Alias, consoleApi, type Fallbacks, type Model, needsKey, type Target } from './consoleApi'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can } from './login'

export const ALIAS_PAGE = 'AI 모델관리/모델 별칭'

/** 서버가 받는 가장 많은 대체 모델 수 */
const MOST_BACKUPS = 5
type Row = Alias & { backups: Target[]; tasks: Fallbacks[] }

const idOf = ({ provider, model }: Target) => `${provider}/${model}`
const isSame = (a: Target[], b: Target[]) => a.map(idOf).join() === b.map(idOf).join()

async function load() {
  const [aliases, models, providers] = await Promise.all([consoleApi.aliases(), consoleApi.models(), consoleApi.providerKeys()])
  const rows = await Promise.all(
    aliases.map(async (alias): Promise<Row> => {
      const orders = await consoleApi.fallbacks(alias.alias)
      return { ...alias, backups: orders.find((order) => !order.task_name)?.models ?? [], tasks: orders.filter((order) => order.task_name) }
    }),
  )
  return { rows, models: models.filter((model) => model.is_enabled), keyed: providers.map(({ provider }) => provider) }
}

/** 서비스가 부르는 이름과 연결된 모델, 그 모델이 실패했을 때 쓸 모델의 순서. 바꾸면 다음 요청부터 바로 적용된다 */
export function AliasPage() {
  const loaded = useLoad(load)
  const [open, setOpen] = useState<{ row?: Row } | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const { data } = loaded
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          모델 별칭 <span className="muted">{data?.rows.length}</span>
        </h2>
        {can('model.edit') && (
          <button className="primary" disabled={!data} onClick={() => setOpen({})}>
            <Plus size={16} aria-hidden /> 별칭 추가
          </button>
        )}
      </div>
      <p className="muted">서비스는 모델 이름 대신 별칭으로 요청해요. 연결 모델을 바꾸면 서비스 코드를 고치지 않아도 다음 요청부터 바뀌어요.</p>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data?.rows.length === 0 && <p className="muted home-empty">등록된 별칭이 없어요.</p>}
      {data && data.rows.length > 0 && (
        <div className="alias-table">
          <div className="small muted" aria-hidden>
            <span>별칭</span>
            <span>연결 모델</span>
            <span>대체 모델</span>
          </div>
          <ul>
            {data.rows.map((row) => (
              <li key={row.alias}>
                <b>{row.alias}</b>
                <span>
                  {row.model} <span className="small muted">{row.provider}</span>
                </span>
                <span className="small muted">
                  {row.backups.map(({ model }) => model).join(' → ') || '없음'}
                  {row.tasks.length > 0 && <span className="policy-note">업무별 순서 {row.tasks.length}개</span>}
                </span>
                <span className="guard-edit">
                  {can('model.edit') && (
                    <button className="icon" aria-label={`${row.alias} 수정`} title="모델 바꾸기" onClick={() => setOpen({ row })}>
                      <Pencil size={16} aria-hidden />
                    </button>
                  )}
                  {can('model.edit') && (
                    <button className="icon" aria-label={`${row.alias} 삭제`} title="별칭 삭제" onClick={() => setRemoving(row.alias)}>
                      <Trash2 size={16} aria-hidden />
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {removing && (
        <DeleteAlias
          alias={removing}
          onClose={() => {
            setRemoving(null)
            loaded.retry()
          }}
        />
      )}
      {data && open && (
        <AliasDialog
          row={open.row}
          models={data.models}
          keyed={data.keyed}
          onClose={() => {
            setOpen(null)
            loaded.retry() // 저장하다 실패했어도 일부는 바뀌었을 수 있다
          }}
        />
      )}
    </section>
  )
}

function DeleteAlias({ alias, onClose }: { alias: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { isSending, error, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function remove(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      await consoleApi.deleteAlias(alias)
      onClose()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose}>
      <form onSubmit={remove}>
        <h2>{alias} 별칭을 삭제할까요?</h2>
        <p className="muted">DB에서 지워지고 되돌릴 수 없어요. 이 이름으로 요청하는 서비스는 바로 실패해요.</p>
        {(alias === 'prism-fast' || alias === 'prism-smart') && <p className="notice danger">Auto Router(prism-auto)가 쓰는 별칭이에요.</p>}
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button className="primary" disabled={isSending}>
            삭제
          </button>
        </div>
      </form>
    </dialog>
  )
}

/** 별칭은 서비스 코드에 적혀 있어서, 만든 뒤에는 이름을 바꾸지 않고 모델만 바꾼다 */
function AliasDialog({ row, models, keyed, onClose }: { row?: Row; models: Model[]; keyed: string[]; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState(row?.alias ?? '')
  const [picked, setPicked] = useState(row ? idOf(row) : '')
  const [backups, setBackups] = useState(row?.backups ?? [])
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  const target = models.find((model) => idOf(model) === picked)
  const rest = models.filter((model) => idOf(model) !== picked && !backups.some((backup) => idOf(backup) === idOf(model)))
  const used = [...(target ? [target] : []), ...backups]
  const noKey = [...new Set(used.map(({ provider }) => provider))].filter((provider) => needsKey(provider) && !keyed.includes(provider))

  function pick(id: string) {
    setPicked(id)
    setBackups(backups.filter((backup) => idOf(backup) !== id)) // 실패한 모델을 대체 모델로 다시 부르지 않게 한다
  }
  const swapUp = (i: number) => setBackups(backups.map((backup, n) => (n === i - 1 ? backups[i] : n === i ? backups[i - 1] : backup)))

  function save(event: FormEvent) {
    event.preventDefault()
    if (!/^[A-Za-z0-9._-]+$/.test(name)) return setError('별칭은 영문, 숫자, 점, 밑줄, 하이픈으로 입력해 주세요')
    if (!target) return setError('연결할 모델을 골라 주세요')
    void send(async () => {
      // 저장 API는 같은 이름이 있으면 덮어쓰므로, 추가할 때는 저장하기 직전에 다시 확인한다
      if (!row && (await consoleApi.aliases()).some(({ alias }) => alias === name)) throw new Error('같은 별칭이 있어요. 목록에서 그 별칭을 수정해 주세요')
      const isOrderChanged = !isSame(backups, row?.backups ?? [])
      if (!row || idOf(row) !== picked) await consoleApi.setAlias(name, target)
      if (isOrderChanged) {
        await consoleApi.setFallbacks(name, backups).catch((reason: Error) => {
          throw new Error(`연결 모델은 저장했지만 대체 모델은 저장하지 못했어요. 창을 닫고 목록에서 다시 수정해 주세요. (${reason.message})`)
        })
      }
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="alias-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="alias-title">{row ? `${row.alias} 모델 바꾸기` : '별칭 추가'}</h2>
        {!row && (
          <label>
            별칭
            <input value={name} maxLength={100} placeholder="예: prism-contract" onChange={(event) => setName(event.target.value.trim())} />
            <span className="small muted">서비스 코드에 적는 이름이라 나중에 바꿀 수 없어요.</span>
          </label>
        )}
        <label>
          연결 모델
          <select value={picked} onChange={(event) => pick(event.target.value)}>
            {!target && <option value="">모델 선택</option>}
            {models.map((model) => (
              <option key={idOf(model)} value={idOf(model)}>
                {model.model} ({model.provider})
              </option>
            ))}
          </select>
          {target && (
            <span className="small muted">
              토큰 100만 개당 입력 ${Number(target.input_price)}, 출력 ${Number(target.output_price)}
            </span>
          )}
        </label>
        <div className="alias-backups">
          <h3>대체 모델</h3>
          <p className="small muted">연결 모델이 실패하면 위에서부터 차례로 불러요.</p>
          {backups.length > 0 && (
            <ol className="policy-list">
              {backups.map((backup, i) => (
                <li key={idOf(backup)} className="row">
                  <span>
                    {backup.model} <span className="small muted">{backup.provider}</span>
                  </span>
                  <span className="policy-tools">
                    {backups.length > 1 && (
                      <>
                        <button type="button" className="icon" aria-label={`${backup.model} 위로`} title="위로" disabled={i === 0} onClick={() => swapUp(i)}>
                          <ArrowUp size={16} aria-hidden />
                        </button>
                        <button type="button" className="icon" aria-label={`${backup.model} 아래로`} title="아래로" disabled={i === backups.length - 1} onClick={() => swapUp(i + 1)}>
                          <ArrowDown size={16} aria-hidden />
                        </button>
                      </>
                    )}
                    <button type="button" className="icon" aria-label={`${backup.model} 빼기`} title="빼기" onClick={() => setBackups(backups.filter((other) => other !== backup))}>
                      <X size={16} aria-hidden />
                    </button>
                  </span>
                </li>
              ))}
            </ol>
          )}
          {rest.length > 0 && backups.length < MOST_BACKUPS && (
            <select aria-label="대체 모델 추가" value="" onChange={(event) => setBackups([...backups, rest.find((model) => idOf(model) === event.target.value)!])}>
              <option value="">대체 모델 추가</option>
              {rest.map((model) => (
                <option key={idOf(model)} value={idOf(model)}>
                  {model.model} ({model.provider})
                </option>
              ))}
            </select>
          )}
          {row && row.tasks.length > 0 && <p className="small muted">따로 순서를 정한 업무는 그 순서를 써요: {row.tasks.map((task) => task.task_name).join(', ')}</p>}
        </div>
        {noKey.length > 0 && <p className="notice warn">공급사 키가 등록되지 않아 이 공급사의 모델은 답하지 못해요: {noKey.join(', ')}</p>}
        {row && <p className="notice warn">저장하면 이 별칭을 쓰는 모든 서비스에 다음 요청부터 적용돼요.</p>}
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
            {row ? '저장' : '추가'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
