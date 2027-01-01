import { Plus, Trash2 } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { consoleApi, type Model, needsKey, type NewModel, PROVIDERS } from './consoleApi'
import { dayLabel } from './format'
import { useSend } from './KeyPage'
import { type Loading, useLoad, Waiting } from './load'
import { can } from './login'

export const MODEL_PAGE = 'AI 모델관리/AI 모델관리'

type ProviderKey = { provider: string; updated_at: string }

/** 공급사 키를 등록하고, 별칭에 연결할 모델을 등록하고 켠다 */
export function ModelPage() {
  const keys = useLoad(consoleApi.providerKeys)
  const models = useLoad(consoleApi.models)
  return (
    <div className="model-page">
      <ProviderKeys loaded={keys} />
      <Models loaded={models} keys={keys.data} />
    </div>
  )
}

type KeyedProvider = 'openai' | 'anthropic' | 'gemini'
const KEYED_PROVIDERS: readonly KeyedProvider[] = ['openai', 'anthropic', 'gemini']

function ProviderKeys({ loaded }: { loaded: Loading<ProviderKey[]> }) {
  const [open, setOpen] = useState<{ provider: KeyedProvider; isNew: boolean } | null>(null)
  const { data } = loaded
  return (
    <section className="card">
      <h2>공급사 키</h2>
      <p className="muted">Prism이 모델을 부를 때 쓰는 키예요. 암호화해서 저장하고, 저장한 뒤에는 다시 볼 수 없어요.</p>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && (
        <ul className="rows">
          {KEYED_PROVIDERS.map((provider) => {
            const key = data.find((k) => k.provider === provider)
            return (
              <li key={provider} className="row provider-row">
                <span>
                  <b>{PROVIDERS[provider]}</b>
                  <span className={`small policy-note ${key ? 'muted' : 'over'}`}>{key ? `${dayLabel(key.updated_at)}에 등록` : '등록된 키가 없어서 이 공급사의 모델을 쓸 수 없어요'}</span>
                </span>
                {can('provider_key.edit') && (
                  <button aria-label={`${PROVIDERS[provider]} 키 ${key ? '바꾸기' : '등록'}`} onClick={() => setOpen({ provider, isNew: !key })}>
                    {key ? '바꾸기' : '등록'}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {open && (
        <ProviderKeyDialog
          {...open}
          onClose={() => {
            setOpen(null)
            loaded.retry()
          }}
        />
      )}
    </section>
  )
}

function ProviderKeyDialog({ provider, isNew, onClose }: { provider: KeyedProvider; isNew: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [key, setKey] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    if (!key.trim()) return setError('공급사에서 받은 키를 입력해 주세요')
    void send(async () => {
      await consoleApi.setProviderKey(provider, key.trim())
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="provider-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="provider-title">
          {PROVIDERS[provider]} 키 {isNew ? '등록' : '바꾸기'}
        </h2>
        <label>
          키
          <input autoFocus type="password" autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)} />
          <span className="small muted">키가 맞는지는 저장할 때 확인하지 않아요. 저장한 뒤 챗봇에서 질문해 확인해 주세요.</span>
        </label>
        {!isNew && <p className="notice warn">저장하면 이전 키는 지워지고, 다음 요청부터 새 키를 써요.</p>}
        <Failure error={error} />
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

const Failure = ({ error }: { error: string }) =>
  error && (
    <p role="alert" className="notice danger">
      {error}
    </p>
  )

const price = (value: string) => `$${Number(value)}`

function Models({ loaded, keys }: { loaded: Loading<Model[]>; keys: ProviderKey[] | null }) {
  const [isOpen, setIsOpen] = useState(false)
  const [removing, setRemoving] = useState<Model | null>(null)
  const { isSending, error, send } = useSend()
  const { data } = loaded
  const isKeyless = ({ provider }: Model) => keys !== null && needsKey(provider) && !keys.some((k) => k.provider === provider)
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          모델 <span className="muted">{data?.length}</span>
        </h2>
        {can('model.edit') && (
          <button className="primary" onClick={() => setIsOpen(true)}>
            <Plus size={16} aria-hidden /> 모델 등록
          </button>
        )}
      </div>
      <p className="muted">켜진 모델만 별칭에 연결할 수 있어요. 요금은 토큰 100만 개당 달러예요.</p>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      <Failure error={error} />
      {data && data.length > 0 && (
        <table className="usage-table">
          <thead>
            <tr className="small muted">
              <th>모델</th>
              <th>입력</th>
              <th>출력</th>
              <th>캐시 읽기</th>
              <th>캐시 저장</th>
              <th>상태</th>
              <th aria-label="켜고 끄기와 삭제" />
            </tr>
          </thead>
          <tbody>
            {data.map((m) => (
              <tr key={`${m.provider}/${m.model}`}>
                <th scope="row">
                  {m.model}
                  <span className="small muted policy-note">
                    {PROVIDERS[m.provider] ?? m.provider}
                    {isKeyless(m) && ' · 공급사 키 없음'}
                  </span>
                </th>
                <td data-label="입력">{price(m.input_price)}</td>
                <td data-label="출력">{price(m.output_price)}</td>
                <td data-label="캐시 읽기">{price(m.cached_price)}</td>
                <td data-label="캐시 저장">{price(m.cache_write_price)}</td>
                <td data-label="상태">
                  <span className={`state ${m.is_enabled ? 'on' : 'off'}`}>{m.is_enabled ? '켜짐' : '꺼짐'}</span>
                </td>
                <td className="model-actions">
                  <button
                    disabled={isSending || !can('model.edit')}
                    aria-label={`${m.model} ${m.is_enabled ? '끄기' : '켜기'}`}
                    onClick={() =>
                      void send(async () => {
                        await consoleApi.switchModel(m, !m.is_enabled)
                        loaded.retry()
                      })
                    }
                  >
                    {m.is_enabled ? '끄기' : '켜기'}
                  </button>
                  {can('model.edit') && (
                    <button className="icon" aria-label={`${m.model} 삭제`} title="모델 삭제" onClick={() => setRemoving(m)}>
                      <Trash2 size={16} aria-hidden />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {removing && (
        <DeleteModel
          target={removing}
          onClose={() => {
            setRemoving(null)
            loaded.retry()
          }}
        />
      )}
      {isOpen && (
        <ModelDialog
          onClose={() => {
            setIsOpen(false)
            loaded.retry()
          }}
        />
      )}
    </section>
  )
}

function DeleteModel({ target, onClose }: { target: Model; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { isSending, error, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function remove(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      await consoleApi.deleteModel(target)
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="delete-model-title">
      <form onSubmit={remove}>
        <h2 id="delete-model-title">{target.model} 모델을 삭제할까요?</h2>
        <p className="muted">DB에서 지워지고 되돌릴 수 없어요. 다시 쓰려면 요금과 함께 새로 등록해야 해요. 지난 요청 기록은 남아요.</p>
        <Failure error={error} />
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary" disabled={isSending}>
            삭제
          </button>
        </div>
      </form>
    </dialog>
  )
}

const PRICES = [
  ['input_price', '입력'],
  ['output_price', '출력'],
  ['cached_price', '캐시에서 읽은 입력'],
  ['cache_write_price', '캐시에 저장한 입력'],
] as const
const LONG = [
  ['long_over', '기준 토큰 수'],
  ['long_input_rate', '입력 요금 배수'],
  ['long_output_rate', '출력 요금 배수'],
] as const
type Field = (typeof PRICES)[number][0] | (typeof LONG)[number][0]
const EMPTY: Record<Field, string> = { input_price: '', output_price: '', cached_price: '', cache_write_price: '', long_over: '', long_input_rate: '', long_output_rate: '' }

/** 요금이 틀리면 비용과 예산도 틀리므로, 비어 있는 칸을 0으로 채우지 않는다 */
function ModelDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [provider, setProvider] = useState<NewModel['provider']>('openai')
  const [name, setName] = useState('')
  const [values, setValues] = useState(EMPTY)
  const [isLong, setIsLong] = useState(false)
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  function save(event: FormEvent) {
    event.preventDefault()
    if (!/^[A-Za-z0-9._:/-]+$/.test(name)) return setError('공급사가 정한 모델 이름을 그대로 입력해 주세요')
    if (PRICES.some(([field]) => !/^\d{1,6}(\.\d{1,6})?$/.test(values[field]))) return setError('요금 네 개를 모두 숫자로 입력해 주세요')
    if (isLong && !(/^[1-9]\d{0,8}$/.test(values.long_over) && [values.long_input_rate, values.long_output_rate].every((rate) => /^\d{1,3}(\.\d{1,3})?$/.test(rate) && Number(rate) > 0)))
      return setError('긴 입력 요금의 기준 토큰 수와 배수를 확인해 주세요')
    const { long_over, long_input_rate, long_output_rate, ...prices } = values
    void send(async () => {
      await consoleApi.createModel({ provider, model: name, ...prices, ...(isLong && { long_over: Number(long_over), long_input_rate, long_output_rate }) })
      dialog.current?.close()
    })
  }
  const input = ([field, label]: readonly [Field, string]) => (
    <label key={field}>
      {label}
      <input inputMode="decimal" value={values[field]} onChange={(event) => setValues({ ...values, [field]: event.target.value.trim() })} />
    </label>
  )
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="model-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="model-title">모델 등록</h2>
        <label>
          공급사
          <select value={provider} onChange={(event) => setProvider(event.target.value as NewModel['provider'])}>
            {Object.entries(PROVIDERS).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          모델 이름
          <input value={name} maxLength={100} placeholder="예: gpt-6-luna" onChange={(event) => setName(event.target.value.trim())} />
        </label>
        <h3>요금 (토큰 100만 개당 달러)</h3>
        <div className="policy-pair">{PRICES.map(input)}</div>
        <label className="model-long">
          <input type="checkbox" checked={isLong} onChange={(event) => setIsLong(event.target.checked)} />
          긴 입력에 더 비싼 요금이 있어요
        </label>
        {isLong && <div className="policy-pair">{LONG.map(input)}</div>}
        <p className="notice warn">요금은 등록한 뒤에 고칠 수 없어요. 공급사의 요금표와 같은지 확인해 주세요. 모델은 꺼진 채로 등록돼요.</p>
        <Failure error={error} />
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
