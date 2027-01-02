import { Pencil, Plus } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Dialog } from '../src/GuardDialogs'
import { Failure } from '../src/PolicyDialogs'
import { ACT, ALL_GUARDS, BUNDLES, type Company, type Guard, MODELS, REQUESTS, SERVERS, type State, toolKey } from './data'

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

/** 쓰고 있는 검사 항목은 뺄 수 없다 */
const USED = '팀 정책이나 보안 예외에서 사용 중'
type Mode = keyof typeof MODE
const ModeSelect = ({ name, mode, disabled, onPick }: { name: string; mode: Mode; disabled?: boolean; onPick: (mode: Mode) => void }) => (
  <select aria-label={`${name} 적용`} disabled={disabled} value={mode} onChange={(event) => onPick(event.target.value as Mode)}>
    <option value="on">{MODE.on}</option>
    <option value="off">{MODE.off}</option>
  </select>
)
const Name = ({ guard }: { guard: Guard }) => (
  <span>
    {guard.name}
    <span className="muted">{ACT[guard.act]}</span>
  </span>
)

/** 회사 기준에 넣을 것을 고른다. 가드레일을 고르면 그 안의 검사 항목이 모두 담기고, 두 탭은 같은 값을 본다 */
function GuardPick({ modes, isUsed, onClose, onSave }: { modes: Record<string, Mode>; isUsed: (id: string) => boolean; onClose: () => void; onSave: (modes: Record<string, Mode>) => void }) {
  const [now, setNow] = useState(modes)
  const [tab, setTab] = useState<'bundle' | 'item'>('bundle')
  const [bundles] = useState(() => [...BUNDLES].sort((a, b) => Number(a.items.every((id) => id in modes)) - Number(b.items.every((id) => id in modes))))
  const toggleAll = (ids: string[], isAll: boolean) =>
    setNow(isAll ? Object.fromEntries(Object.entries(now).filter(([id]) => !ids.includes(id) || isUsed(id))) : { ...Object.fromEntries(ids.map((id) => [id, 'on' as Mode])), ...now })
  // 아직 안 넣은 것을 위에 둔다. 고르는 동안에는 줄이 움직이지 않는다
  const [lines] = useState(() => [...ALL_GUARDS].sort((a, b) => Number(a.id in modes) - Number(b.id in modes)))
  return (
    <Dialog title="검사 항목 추가" onClose={onClose}>
      <form
        className="rail-form"
        onSubmit={(event) => {
          event.preventDefault()
          onSave(now)
        }}
      >
        <div className="tabs co-tabs" role="group" aria-label="고르는 단위">
          <button type="button" aria-pressed={tab === 'bundle'} onClick={() => setTab('bundle')}>
            가드레일
          </button>
          <button type="button" aria-pressed={tab === 'item'} onClick={() => setTab('item')}>
            검사 항목
          </button>
        </div>
        {tab === 'bundle' ? (
          <ul className="pol-rows co-items co-pool" tabIndex={0}>
            {bundles.map((b) => {
              const count = b.items.filter((id) => id in now).length
              const isAll = count === b.items.length
              const isLocked = isAll && b.items.every(isUsed)
              return (
                <li key={b.id}>
                  <label title={isLocked ? USED : undefined}>
                    <input
                      type="checkbox"
                      aria-label={b.name}
                      disabled={isLocked}
                      checked={isAll}
                      ref={(box) => {
                        if (box) box.indeterminate = count > 0 && !isAll
                      }}
                      onChange={() => toggleAll(b.items, isAll)}
                    />
                    <span>
                      {b.name}
                      <span className="muted">{ALL_GUARDS.filter((g) => b.items.includes(g.id)).map((g) => g.name).join(', ')}</span>
                    </span>
                  </label>
                  <b className={count ? 'co-on' : 'muted'}>
                    {count}/{b.items.length}
                  </b>
                </li>
              )
            })}
          </ul>
        ) : (
          <ul className="pol-rows co-items co-pool" tabIndex={0}>
          {lines.map((g) => (
            <li key={g.id}>
              <label title={isUsed(g.id) ? USED : undefined}>
                <input
                  type="checkbox"
                  aria-label={g.name}
                  disabled={isUsed(g.id)}
                  checked={g.id in now}
                  onChange={() => {
                    const { [g.id]: old, ...rest } = now
                    setNow(old ? rest : { ...now, [g.id]: 'on' })
                  }}
                />
                <Name guard={g} />
              </label>
              <ModeSelect name={g.name} disabled={!(g.id in now)} mode={now[g.id] ?? 'on'} onPick={(mode) => setNow({ ...now, [g.id]: mode })} />
            </li>
          ))}
        </ul>
        )}
        <Actions name="확인" onClose={onClose} />
      </form>
    </Dialog>
  )
}

/** 고른 검사 항목 하나의 적용 방식을 바꾸거나 뺀다 */
function GuardEdit({ guard, mode, isUsed, onClose, onRemove, onSave }: { guard: Guard; mode: Mode; isUsed: boolean; onClose: () => void; onRemove: () => void; onSave: (mode: Mode) => void }) {
  const [now, setNow] = useState(mode)
  return (
    <Dialog title="검사 항목 수정" onClose={onClose}>
      <form
        className="rail-form"
        onSubmit={(event) => {
          event.preventDefault()
          onSave(now)
        }}
      >
        <ul className="pol-rows co-items">
          <li>
            <Name guard={guard} />
            <ModeSelect name={guard.name} mode={now} onPick={setNow} />
          </li>
        </ul>
        <Actions name="수정" onClose={onClose}>
          <button type="button" className="co-delete" disabled={isUsed} title={isUsed ? USED : undefined} onClick={onRemove}>
            빼기
          </button>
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
                {note && <span className="muted">{note}</span>}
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

/** 전자결재를 거칠 신청 고르기 */
export function RequestForm({ picked, onClose, onSave }: { picked: string[]; onClose: () => void; onSave: (ids: string[]) => void }) {
  const [ids, setIds] = useState(picked)
  const [error, setError] = useState('')
  return (
    <Dialog title="전자결재 신청 추가" onClose={onClose}>
      <form
        className="rail-form"
        onChange={() => setError('')}
        onSubmit={(event) => {
          event.preventDefault()
          if (!ids.length) return setError('신청 선택 필요')
          onSave(ids)
        }}
      >
        <ul className="pol-rows co-items">
          {REQUESTS.map((r) => (
            <li key={r.id}>
              <label>
                <input type="checkbox" checked={ids.includes(r.id)} onChange={() => setIds(ids.includes(r.id) ? ids.filter((id) => id !== r.id) : [...ids, r.id])} />
                {r.name} 신청
              </label>
            </li>
          ))}
        </ul>
        <Failure error={error} />
        <Actions name="확인" onClose={onClose} />
      </form>
    </Dialog>
  )
}

const MODEL_LINES = MODELS.map((m): Line => [m.alias, m.alias, ''])
const TOOL_LINES = SERVERS.flatMap((s) => s.tools.map((t): Line => [toolKey(s.id, t.name), `${s.name} ${t.about}`, t.isWrite ? '쓰기' : '읽기']))

/** 회사 기준. 고친 것은 위의 적용하기를 눌러야 적용된다 */
export function Rules({ state, draft, change }: { state: State; draft: Company; change: (more: Partial<Company>) => void }) {
  /** 연 창: 검사 항목 고르기, 고칠 검사 항목, 모델, 도구 */
  const [opened, setOpened] = useState<'new' | 'models' | 'tools' | Guard | null>(null)
  const close = () => setOpened(null)
  const guard = typeof opened === 'object' ? opened : null
  const isUsed = (id: string) => state.exceptions.some((e) => e.guard === id) || [...state.llm.map((p) => p.guards), ...state.mcp.flatMap((p) => [p.input, p.output])].some((ids) => ids?.includes(id))
  const modes: Record<string, Mode> = Object.fromEntries(draft.rails.map((g) => [g.id, draft.guards.includes(g.id) ? 'on' : 'off']))
  const save = (next: Record<string, Mode>) => {
    // 새로 넣은 것이 맨 위에 보인다
    const rails = [...ALL_GUARDS.filter((g) => g.id in next && !(g.id in modes)), ...draft.rails.filter((g) => g.id in next)]
    change({ rails, guards: rails.filter((g) => next[g.id] === 'on').map((g) => g.id) })
    setOpened(null)
  }
  const allow = opened === 'models' || opened === 'tools' ? opened : null
  return (
    <section className="card" aria-label="회사 기준">
      <h2>회사 기준</h2>
      <div className="co-rules">
        <div role="group" aria-label="검사 항목">
          <div className="row">
            <h3>검사 항목</h3>
            <button onClick={() => setOpened('new')}>
              <Plus size={16} aria-hidden /> 추가
            </button>
          </div>
          <ul className="pol-rows" tabIndex={0}>
            {draft.rails.map((g) => {
              const isOn = draft.guards.includes(g.id)
              return (
                <li key={g.id}>
                  <Name guard={g} />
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
                    {note && <span className="muted">{note}</span>}
                  </span>
                  <b className={draft[key].includes(id) ? 'co-on' : 'co-no'}>{draft[key].includes(id) ? '허용' : '막기'}</b>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      {opened === 'new' && <GuardPick modes={modes} isUsed={isUsed} onClose={close} onSave={save} />}
      {guard && (
        <GuardEdit
          guard={guard}
          mode={modes[guard.id]}
          isUsed={isUsed(guard.id)}
          onClose={close}
          onRemove={() => save(Object.fromEntries(Object.entries(modes).filter(([id]) => id !== guard.id)))}
          onSave={(mode) => save({ ...modes, [guard.id]: mode })}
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
