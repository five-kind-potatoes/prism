import { Plus, X } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { type Item, listOf, ruleOf, shapeText, wrong } from './guardExample'

/** 항목이 실제로 찾는 값과 규칙. 값은 여기서 바로 더하고 뺀다. 저장은 가드레일 전체를 저장할 때 한다 */
export function GuardRaw({ item, onChange }: { item: Item; onChange: (item: Item) => void }) {
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    void panel.current?.scrollIntoView({ block: 'nearest' }) // 크롬에서는 Promise를 돌려주므로 그대로 반환하면 안 된다
  }, [])
  const rule = ruleOf(item)
  const isList = !item.built && (item.how === 'word' || item.how === 'shape')
  /** 바꾼 값에 문제가 있으면 이유를 돌려주고 바꾸지 않는다 */
  function save(more: Partial<Item>): string {
    const next = { ...item, ...more }
    const bad = wrong(next, []) || (next.more ? wrong({ ...next, built: undefined, how: 'shape', body: next.more }, []) : '')
    if (!bad) onChange(next)
    return bad
  }
  return (
    <div ref={panel} className="rail-raw" id={`raw-${item.id}`}>
      {isList && (
        <Values
          name={item.how === 'word' ? '찾는 단어' : '번호 예시'}
          hint={item.how === 'word' ? '새봄물산' : 'AB-12345'}
          text={item.body}
          isRequired
          note={item.how === 'shape' ? shapeText : undefined}
          onSave={(body) => save({ body })}
        />
      )}
      {!isList && (
        <Part name={item.how === 'ai' ? '판단 기준' : item.built ? '기본 예시' : '정규식'}>
          {item.how === 'regex' ? <code>{item.body}</code> : <p>{item.body}</p>}
        </Part>
      )}
      {item.built && <Values name="추가한 번호 예시" hint="1588-1234" text={item.more ?? ''} note={shapeText} onSave={(more) => save({ more })} />}
      {rule && item.how === 'shape' && (
        <Part name="찾는 규칙">
          {item.rule && <p>{item.rule}</p>}
          {rule !== item.rule && <code>{rule.replace(`${item.rule}\n`, '')}</code>}
        </Part>
      )}
      <Values name="제외할 값" hint={item.how === 'ai' ? '채용 공고 작성' : '예외로 둘 값'} text={item.skip} onSave={(skip) => save({ skip })} />
    </div>
  )
}

const Part = ({ name, children }: { name: string; children: ReactNode }) => (
  <section>
    <h4>{name}</h4>
    {children}
  </section>
)

type ValuesProps = {
  name: string
  hint: string
  /** 쉼표나 줄바꿈으로 나눈 값 */
  text: string
  /** 마지막 하나는 뺄 수 없다 */
  isRequired?: boolean
  note?: (value: string) => string
  onSave: (text: string) => string
}
function Values({ name, hint, text, isRequired, note, onSave }: ValuesProps) {
  const [input, setInput] = useState('')
  const [error, setError] = useState('')
  const values = listOf(text)
  function add() {
    const typed = [...new Set(listOf(input))]
    const fresh = typed.filter((value) => !values.some((old) => old.toLowerCase() === value.toLowerCase()))
    if (!typed.length) return setError('추가할 값 입력 필요')
    if (!fresh.length) return setError('이미 있는 값')
    const bad = onSave([...values, ...fresh].join(', '))
    setError(bad)
    if (!bad) setInput('')
  }
  return (
    <Part name={values.length ? `${name} ${values.length}` : name}>
      {values.length > 0 && (
        <ul className="rail-values">
          {values.map((value) => (
            <li key={value} title={note?.(value)}>
              {value}
              {!(isRequired && values.length === 1) && (
                <button
                  type="button"
                  className="icon"
                  aria-label={`${value} 빼기`}
                  title="빼기"
                  onClick={() => setError(onSave(values.filter((old) => old !== value).join(', ')))}
                >
                  <X size={14} aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <form
        className="rail-more"
        onSubmit={(event) => {
          event.preventDefault()
          add()
        }}
      >
        <input
          aria-label={`${name} 추가`}
          maxLength={500}
          value={input}
          placeholder={`예: ${hint}`}
          onChange={(event) => {
            setInput(event.target.value)
            setError('')
          }}
        />
        <button>
          <Plus size={16} aria-hidden /> 추가
        </button>
      </form>
      {error && (
        <p role="alert" className="over small">
          {error}
        </p>
      )}
    </Part>
  )
}
