import { Plus } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { consoleApi, hasKey, type Model, type Provider, providerName, PROVIDERS } from './consoleApi'
import { dayLabel } from './format'
import { useSend } from './KeyPage'
import { type Loading, useLoad, Waiting } from './load'

export const MODEL_PAGE = 'AI 모델관리/AI 모델관리'

/** 공급사와 키를 등록하고, 별칭에 연결할 모델을 등록하고 켠다 */
export function ModelPage() {
  const providers = useLoad(consoleApi.providers)
  const models = useLoad(consoleApi.models)
  return (
    <div className="model-page">
      <Providers loaded={providers} models={models.data} />
      <Models loaded={models} providers={providers.data} />
    </div>
  )
}

type Open = { type: 'add' } | { type: 'key' | 'delete'; provider: Provider }

function Providers({ loaded, models }: { loaded: Loading<Provider[]>; models: Model[] | null }) {
  const [open, setOpen] = useState<Open | null>(null)
  const { data } = loaded
  const close = () => {
    setOpen(null)
    loaded.retry()
  }
  return (
    <section className="card">
      <div className="card-head">
        <h2>공급사</h2>
        <button className="primary" onClick={() => setOpen({ type: 'add' })}>
          <Plus size={16} aria-hidden /> 공급사 추가
        </button>
      </div>
      <p className="muted">Prism이 모델을 부르는 곳과 그때 쓰는 키예요. 키는 암호화해서 저장하고, 저장한 뒤에는 다시 볼 수 없어요.</p>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && (
        <ul className="rows">
          {data.map((p) => {
            const name = providerName(p.provider)
            return (
              <li key={p.provider} className="row provider-row">
                <span>
                  <b>{name}</b>
                  {p.base_url && <span className="small muted policy-note provider-url">{p.base_url}</span>}
                  <span className="small muted policy-note">{p.updated_at ? `${dayLabel(p.updated_at)}에 키 등록` : '등록된 키가 없어서 이 공급사의 모델을 쓸 수 없어요'}</span>
                </span>
                <span className="provider-buttons">
                  <button aria-label={`${name} 키 ${p.updated_at ? '바꾸기' : '등록'}`} onClick={() => setOpen({ type: 'key', provider: p })}>
                    키 {p.updated_at ? '바꾸기' : '등록'}
                  </button>
                  {/* 모델이 있으면 서버도 거절한다 */}
                  {p.base_url && models && !models.some((m) => m.provider === p.provider) && (
                    <button aria-label={`${name} 지우기`} onClick={() => setOpen({ type: 'delete', provider: p })}>
                      지우기
                    </button>
                  )}
                </span>
              </li>
            )
          })}
        </ul>
      )}
      {open?.type === 'add' && <ProviderDialog onClose={close} />}
      {open?.type === 'key' && <ProviderKeyDialog provider={open.provider} onClose={close} />}
      {open?.type === 'delete' && <DeleteDialog provider={open.provider} onClose={close} />}
    </section>
  )
}

/** 질문과 키가 이 주소로 나가므로, 저장하기 전에 주소를 확인하게 한다 */
function ProviderDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [key, setKey] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    if (!/^[a-z0-9][a-z0-9-]{0,49}$/.test(name)) return setError('이름은 영어 소문자, 숫자, 붙임표(-)로 입력해 주세요')
    if (!url) return setError('API 주소를 입력해 주세요')
    if (!key.trim()) return setError('공급사에서 받은 키를 입력해 주세요')
    void send(async () => {
      await consoleApi.createProvider({ name, base_url: url, key: key.trim() })
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="provider-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="provider-title">공급사 추가</h2>
        <p className="small muted">OpenAI와 같은 형식(Chat Completions)으로 답하는 공급사만 쓸 수 있어요.</p>
        <label>
          이름
          <input autoFocus value={name} maxLength={50} placeholder="예: mistral" onChange={(event) => setName(event.target.value.trim())} />
        </label>
        <label>
          API 주소
          <input type="text" inputMode="url" value={url} maxLength={300} placeholder="예: https://api.mistral.ai/v1" onChange={(event) => setUrl(event.target.value.trim())} />
          <span className="small muted">공급사 문서에서 OpenAI 호환 주소(base URL)를 찾아 넣어 주세요. 끝의 /chat/completions는 빼 주세요.</span>
        </label>
        <label>
          키
          <input type="password" autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)} />
        </label>
        <p className="notice warn">질문과 키가 이 주소로 나가요. 믿을 수 있는 공급사인지 확인해 주세요. 이름과 주소는 나중에 바꿀 수 없어요.</p>
        <Failure error={error} />
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary" disabled={isSending}>
            추가
          </button>
        </div>
      </form>
    </dialog>
  )
}

function DeleteDialog({ provider: { provider }, onClose }: { provider: Provider; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { isSending, error, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="provider-title">
      <h2 id="provider-title">{provider} 공급사를 지울까요?</h2>
      <p className="muted policy-warn">저장된 키도 함께 지워요. 다시 쓰려면 주소와 키를 새로 입력해야 해요.</p>
      <Failure error={error} />
      <div className="actions">
        <button autoFocus onClick={() => dialog.current?.close()}>
          취소
        </button>
        <button
          className="reject"
          disabled={isSending}
          onClick={() =>
            void send(async () => {
              await consoleApi.deleteProvider(provider)
              dialog.current?.close()
            })
          }
        >
          지우기
        </button>
      </div>
    </dialog>
  )
}

function ProviderKeyDialog({ provider: { provider, updated_at }, onClose }: { provider: Provider; onClose: () => void }) {
  const isNew = updated_at === null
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
          {providerName(provider)} 키 {isNew ? '등록' : '바꾸기'}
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

function Models({ loaded, providers }: { loaded: Loading<Model[]>; providers: Provider[] | null }) {
  const [isOpen, setIsOpen] = useState(false)
  const { isSending, error, send } = useSend()
  const { data } = loaded
  const isKeyless = ({ provider }: Model) => providers !== null && !hasKey(providers, provider)
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          모델 <span className="muted">{data?.length}</span>
        </h2>
        <button className="primary" onClick={() => setIsOpen(true)}>
          <Plus size={16} aria-hidden /> 모델 등록
        </button>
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
              <th aria-label="켜고 끄기" />
            </tr>
          </thead>
          <tbody>
            {data.map((m) => (
              <tr key={`${m.provider}/${m.model}`}>
                <th scope="row">
                  {m.model}
                  <span className="small muted policy-note">
                    {providerName(m.provider)}
                    {isKeyless(m) && ' · 공급사 키 없음'}
                  </span>
                </th>
                <td data-label="입력">{price(m.input_price)}</td>
                <td data-label="출력">{price(m.output_price)}</td>
                <td data-label="캐시 읽기">{price(m.cached_price)}</td>
                <td data-label="캐시 저장">{price(m.cache_write_price)}</td>
                <td data-label="상태">{m.is_enabled ? '켜짐' : <span className="muted">꺼짐</span>}</td>
                <td>
                  <button
                    disabled={isSending}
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
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {isOpen && (
        <ModelDialog
          providers={providers?.map((p) => p.provider) ?? []}
          onClose={() => {
            setIsOpen(false)
            loaded.retry()
          }}
        />
      )}
    </section>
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
function ModelDialog({ providers, onClose }: { providers: string[]; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [provider, setProvider] = useState('openai')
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
          <select value={provider} onChange={(event) => setProvider(event.target.value)}>
            {[...new Set([...providers, ...Object.keys(PROVIDERS)])].map((id) => (
              <option key={id} value={id}>
                {providerName(id)}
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
