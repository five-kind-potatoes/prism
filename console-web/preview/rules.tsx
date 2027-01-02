import { Pencil, Plus } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Dialog } from '../src/GuardDialogs'
import { Failure } from '../src/PolicyDialogs'
import { ACT, type Act, type Company, type Guard, ITEMS, MODELS, SERVERS, type State, toolKey } from './data'

const MODE = { on: '항상 검사', off: '팀에서 선택' }
const Actions = ({ name, onClose, children }: { name: string; onClose: () => void; children?: ReactNode }) => (
  <div className="security-actions">
    {children}
    <button type="button" onClick={onClose}>
      취소
    </button>
    <button className="primary">{name}</button>
  </div>
)

/** 가드레일 추가와 수정. 수정할 때는 guard가 있다 */
function GuardForm({ guard, mode, others, isUsed, onClose, onDelete, onSave }: { guard?: Guard; mode: keyof typeof MODE; others: string[]; isUsed: boolean; onClose: () => void; onDelete: () => void; onSave: (guard: Guard, mode: keyof typeof MODE) => void }) {
  const [name, setName] = useState(guard?.name ?? '')
  const [now, setNow] = useState(mode)
  const [acts, setActs] = useState<Record<string, Act>>(Object.fromEntries(guard?.items.map((i) => [i.name, i.act]) ?? []))
  const [error, setError] = useState('')
  // 이미 담은 것을 위에 둔다. 고르는 동안에는 줄이 움직이지 않는다
  const [lines] = useState(() => [...ITEMS].sort((a, b) => Number(b.name in acts) - Number(a.name in acts)))
  return (
    <Dialog title={guard ? '가드레일 수정' : '가드레일 추가'} onClose={onClose}>
      <form
        className="rail-form"
        onChange={() => setError('')}
        onSubmit={(event) => {
          event.preventDefault()
          const items = ITEMS.filter((i) => acts[i.name]).map((i) => ({ ...i, act: acts[i.name] }))
          if (!name.trim()) return setError('이름 입력 필요')
          if (others.includes(name.trim())) return setError('같은 이름의 가드레일 있음')
          if (!items.length) return setError('검사 대상 선택 필요')
          onSave({ id: guard?.id ?? `new${Date.now()}`, name: name.trim(), items }, now)
        }}
      >
        <label>
          이름
          <input autoFocus={!guard} maxLength={20} value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label>
          적용
          <select value={now} onChange={(event) => setNow(event.target.value as keyof typeof MODE)}>
            <option value="on">{MODE.on}</option>
            <option value="off">{MODE.off}</option>
          </select>
        </label>
        <fieldset>
          <legend>검사 대상</legend>
          <ul className="pol-rows co-items" tabIndex={0}>
            {lines.map((i) => (
              <li key={i.name}>
                <label>
                  <input
                    type="checkbox"
                    checked={!!acts[i.name]}
                    onChange={() => {
                      const { [i.name]: old, ...rest } = acts
                      setActs(old ? rest : { ...acts, [i.name]: i.act })
                    }}
                  />
                  {i.name}
                </label>
                <select aria-label={`${i.name} 처리`} disabled={!acts[i.name]} value={acts[i.name] ?? i.act} onChange={(event) => setActs({ ...acts, [i.name]: event.target.value as Act })}>
                  {/* 기밀 질문은 틀릴 때가 있어 기록만 한다 */}
                  {(i.act === 'log' ? (['log'] as const) : (['block', 'mask', 'log'] as const)).map((act) => (
                    <option key={act} value={act}>
                      {ACT[act]}
                    </option>
                  ))}
                </select>
              </li>
            ))}
          </ul>
        </fieldset>
        <Failure error={error} />
        <Actions name={guard ? '수정' : '추가'} onClose={onClose}>
          {guard && (
            <button type="button" className="co-delete" disabled={isUsed} title={isUsed ? '팀 정책에서 사용 중' : undefined} onClick={onDelete}>
              삭제
            </button>
          )}
        </Actions>
      </form>
    </Dialog>
  )
}

type Line = [id: string, name: string, note: string]
function AllowForm({ title, list, picked, onClose, onSave }: { title: string; list: Line[]; picked: string[]; onClose: () => void; onSave: (ids: string[]) => void }) {
  const [ids, setIds] = useState(picked)
  return (
    <Dialog title={`${title} 수정`} onClose={onClose}>
      <form
        className="rail-form"
        onSubmit={(event) => {
          event.preventDefault()
          onSave(list.map(([id]) => id).filter((id) => ids.includes(id)))
        }}
      >
        <ul className="pol-rows co-items" tabIndex={0}>
          {list.map(([id, name, note]) => (
            <li key={id}>
              <span>
                {name}
                <span className="muted">{note}</span>
              </span>
              <select aria-label={`${name} 허용`} value={ids.includes(id) ? 'on' : 'off'} onChange={(event) => setIds(event.target.value === 'on' ? [...ids, id] : ids.filter((v) => v !== id))}>
                <option value="on">허용</option>
                <option value="off">막기</option>
              </select>
            </li>
          ))}
        </ul>
        <Actions name="수정" onClose={onClose} />
      </form>
    </Dialog>
  )
}

const MODEL_LINES = MODELS.map((m): Line => [m.alias, m.alias, m.model])
const TOOL_LINES = SERVERS.flatMap((s) => s.tools.map((t): Line => [toolKey(s.id, t.name), `${s.name} ${t.about}`, t.isWrite ? '쓰기' : '읽기']))

/** 회사 기준. 고친 것은 위의 적용하기를 눌러야 적용된다 */
export function Rules({ state, draft, change }: { state: State; draft: Company; change: (more: Partial<Company>) => void }) {
  /** 연 창: 새 가드레일, 고칠 가드레일, 모델, 도구 */
  const [opened, setOpened] = useState<'new' | 'models' | 'tools' | Guard | null>(null)
  const close = () => setOpened(null)
  const guard = typeof opened === 'object' ? opened : null
  const isUsed = !!guard && (state.exceptions.some((e) => e.guard === guard.id) || [...state.llm.map((p) => p.guards), ...state.mcp.flatMap((p) => [p.input, p.output])].some((ids) => ids?.includes(guard.id)))
  const allow = opened === 'models' || opened === 'tools' ? opened : null
  return (
    <section className="card" aria-label="회사 기준">
      <h2>회사 기준</h2>
      <div className="co-rules">
        <div role="group" aria-label="가드레일">
          <div className="row">
            <h3>가드레일</h3>
            <button onClick={() => setOpened('new')}>
              <Plus size={16} aria-hidden /> 추가
            </button>
          </div>
          <ul className="pol-rows" tabIndex={0}>
            {draft.rails.map((g) => {
              const items = g.items.map((i) => i.name).join(', ')
              const isOn = draft.guards.includes(g.id)
              return (
                <li key={g.id}>
                  <span>
                    {g.name}
                    {items !== g.name && <span className="muted">{items}</span>}
                  </span>
                  <b className={isOn ? 'co-on' : 'muted'}>{MODE[isOn ? 'on' : 'off']}</b>
                  <button className="icon" aria-label={`${g.name} 수정`} title="수정" onClick={() => setOpened(g)}>
                    <Pencil size={16} aria-hidden />
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
        {(
          [
            ['models', 'AI 모델', MODEL_LINES],
            ['tools', 'MCP 도구', TOOL_LINES],
          ] as const
        ).map(([key, title, list]) => (
          <div key={key} role="group" aria-label={title}>
            <div className="row">
              <h3>{title}</h3>
              <button onClick={() => setOpened(key)}>
                <Pencil size={16} aria-hidden /> 수정
              </button>
            </div>
            <ul className="pol-rows" tabIndex={0}>
              {list.map(([id, name, note]) => (
                <li key={id}>
                  <span>
                    {name}
                    <span className="muted">{note}</span>
                  </span>
                  <b className={draft[key].includes(id) ? 'co-on' : 'co-no'}>{draft[key].includes(id) ? '허용' : '막기'}</b>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      {(opened === 'new' || guard) && (
        <GuardForm
          guard={guard ?? undefined}
          mode={!guard || draft.guards.includes(guard.id) ? 'on' : 'off'}
          others={draft.rails.filter((g) => g.id !== guard?.id).map((g) => g.name)}
          isUsed={isUsed}
          onClose={close}
          onDelete={() => {
            change({ rails: draft.rails.filter((g) => g.id !== guard?.id), guards: draft.guards.filter((id) => id !== guard?.id) })
            close()
          }}
          onSave={(saved, mode) => {
            const rest = draft.guards.filter((id) => id !== saved.id)
            change({ rails: guard ? draft.rails.map((g) => (g.id === saved.id ? saved : g)) : [saved, ...draft.rails], guards: mode === 'on' ? [...rest, saved.id] : rest })
            close()
          }}
        />
      )}
      {allow && (
        <AllowForm
          title={allow === 'models' ? 'AI 모델' : 'MCP 도구'}
          list={allow === 'models' ? MODEL_LINES : TOOL_LINES}
          picked={draft[allow]}
          onClose={close}
          onSave={(ids) => {
            change({ [allow]: ids })
            close()
          }}
        />
      )}
    </section>
  )
}
