import { Pencil, Plus } from 'lucide-react'
import { type FormEvent, type ReactNode, useState } from 'react'
import type { CompanyBody, CompanyItem, CompanyPolicy, CompanyServer, ItemMode } from './consoleApi'
import { ACTS } from './guardExample'
import { Dialog } from './GuardDialogs'
import { Failure } from './PolicyDialogs'

const MODE: Record<Exclude<ItemMode, 'out'>, string> = { always: '항상 검사', team: '팀에서 선택' }
const Actions = ({ name, onClose, children }: { name: string; onClose: () => void; children?: ReactNode }) => (
  <div className="security-actions">
    {children}
    <button type="button" onClick={onClose}>
      취소
    </button>
    <button className="primary">{name}</button>
  </div>
)
const saving = (save: () => void) => (event: FormEvent) => {
  event.preventDefault()
  save()
}

/** 쓰고 있는 검사 항목은 뺄 수 없다 */
const USED = '팀 정책이나 보안 예외에서 사용 중'
type Modes = Record<number, ItemMode>
const ModeSelect = ({ name, mode, disabled, onPick }: { name: string; mode: ItemMode; disabled?: boolean; onPick: (mode: ItemMode) => void }) => (
  <select aria-label={`${name} 적용`} disabled={disabled} value={mode === 'out' ? 'always' : mode} onChange={(event) => onPick(event.target.value as ItemMode)}>
    {Object.entries(MODE).map(([value, label]) => (
      <option key={value} value={value}>
        {label}
      </option>
    ))}
  </select>
)
const Name = ({ item }: { item: CompanyItem }) => (
  <span>
    {item.name}
    <span className="muted">{ACTS[item.action]}</span>
  </span>
)

/** 회사 기준에 넣을 것을 고른다. 가드레일을 고르면 그 안의 검사 항목이 모두 담기고, 두 탭은 같은 값을 본다 */
function ItemPick({ items, modes, onClose, onSave }: { items: CompanyItem[]; modes: Modes; onClose: () => void; onSave: (modes: Modes) => void }) {
  const [now, setNow] = useState(modes)
  const [tab, setTab] = useState<'bundle' | 'item'>('bundle')
  const isIn = (id: number, from = now) => from[id] !== 'out'
  // 아직 안 넣은 것을 위에 둔다. 고르는 동안에는 줄이 움직이지 않는다
  const [lines] = useState(() => [...items].sort((a, b) => Number(isIn(a.id)) - Number(isIn(b.id))))
  const [bundles] = useState(() =>
    [...new Set(items.flatMap((i) => i.guardrails))]
      .map((name) => ({ name, items: items.filter((i) => i.guardrails.includes(name)) }))
      .sort((a, b) => Number(a.items.every((i) => isIn(i.id))) - Number(b.items.every((i) => isIn(i.id)))),
  )
  const toggleAll = (mine: CompanyItem[], isAll: boolean) => setNow({ ...now, ...Object.fromEntries(mine.filter((i) => (isAll ? !i.is_used : !isIn(i.id))).map((i) => [i.id, isAll ? 'out' : 'always'] as const)) })
  return (
    <Dialog title="검사 항목 추가" onClose={onClose}>
      <form className="rail-form" onSubmit={saving(() => onSave(now))}>
        <div className="tabs co-tabs" role="group" aria-label="고르는 단위">
          <button type="button" aria-pressed={tab === 'bundle'} onClick={() => setTab('bundle')}>
            가드레일
          </button>
          <button type="button" aria-pressed={tab === 'item'} onClick={() => setTab('item')}>
            검사 항목
          </button>
        </div>
        <ul className="pol-rows co-items co-pool" tabIndex={0} key={tab}>
          {tab === 'bundle'
            ? bundles.map(({ name, items: mine }) => {
                const count = mine.filter((i) => isIn(i.id)).length
                const isAll = count === mine.length
                const isLocked = isAll && mine.every((i) => i.is_used)
                return (
                  <li key={name}>
                    <label title={isLocked ? USED : undefined}>
                      <input
                        type="checkbox"
                        aria-label={name}
                        disabled={isLocked}
                        checked={isAll}
                        ref={(box) => {
                          if (box) box.indeterminate = count > 0 && !isAll
                        }}
                        onChange={() => toggleAll(mine, isAll)}
                      />
                      <span>
                        {name}
                        <span className="muted">{mine.map((i) => i.name).join(', ')}</span>
                      </span>
                    </label>
                    <b className={count ? 'co-on' : 'muted'}>
                      {count}/{mine.length}
                    </b>
                  </li>
                )
              })
            : lines.map((item) => {
                const isLocked = item.is_used && isIn(item.id)
                return (
                  <li key={item.id}>
                    <label title={isLocked ? USED : undefined}>
                      <input type="checkbox" aria-label={item.name} disabled={isLocked} checked={isIn(item.id)} onChange={(event) => setNow({ ...now, [item.id]: event.target.checked ? 'always' : 'out' })} />
                      <Name item={item} />
                    </label>
                    <ModeSelect name={item.name} disabled={!isIn(item.id)} mode={now[item.id]} onPick={(mode) => setNow({ ...now, [item.id]: mode })} />
                  </li>
                )
              })}
        </ul>
        <Actions name="확인" onClose={onClose} />
      </form>
    </Dialog>
  )
}

/** 검사 항목 하나의 적용 방식을 바꾸거나 뺀다 */
function ItemEdit({ item, mode, onClose, onSave }: { item: CompanyItem; mode: ItemMode; onClose: () => void; onSave: (mode: ItemMode) => void }) {
  const [now, setNow] = useState(mode)
  return (
    <Dialog title="검사 항목 수정" onClose={onClose}>
      <form className="rail-form" onSubmit={saving(() => onSave(now))}>
        <ul className="pol-rows co-items">
          <li>
            <Name item={item} />
            <ModeSelect name={item.name} mode={now} onPick={setNow} />
          </li>
        </ul>
        <Actions name="수정" onClose={onClose}>
          <button type="button" className="co-delete" disabled={item.is_used} title={item.is_used ? USED : undefined} onClick={() => onSave('out')}>
            빼기
          </button>
        </Actions>
      </form>
    </Dialog>
  )
}

function ModelForm({ aliases, blocked, onClose, onSave }: { aliases: string[]; blocked: string[]; onClose: () => void; onSave: (blocked: string[]) => void }) {
  const [off, setOff] = useState(blocked)
  const [error, setError] = useState('')
  return (
    <Dialog title="AI 모델 수정" onClose={onClose}>
      <form className="rail-form" onChange={() => setError('')} onSubmit={saving(() => (aliases.every((a) => off.includes(a)) ? setError('모델 1개 이상 허용 필요') : onSave(off)))}>
        <ul className="pol-rows co-items" tabIndex={0}>
          {aliases.map((alias) => (
            <li key={alias}>
              <span>{alias}</span>
              <select aria-label={`${alias} 허용`} value={off.includes(alias) ? 'off' : 'on'} onChange={(event) => setOff(event.target.value === 'off' ? [...off, alias] : off.filter((a) => a !== alias))}>
                <option value="on">허용</option>
                <option value="off">막기</option>
              </select>
            </li>
          ))}
        </ul>
        <Failure error={error} />
        <Actions name="수정" onClose={onClose} />
      </form>
    </Dialog>
  )
}

/** 전자결재를 거칠 신청 */
export const REQUESTS = [
  ['approves_budget', '예산 신청'],
  ['approves_exception', '보안 예외 신청'],
] as const
export type RequestKey = (typeof REQUESTS)[number][0]
export function RequestForm({ picked, onClose, onSave }: { picked: RequestKey[]; onClose: () => void; onSave: (keys: RequestKey[]) => void }) {
  const [keys, setKeys] = useState(picked)
  const [error, setError] = useState('')
  return (
    <Dialog title="전자결재 신청 추가" onClose={onClose}>
      <form className="rail-form" onChange={() => setError('')} onSubmit={saving(() => (keys.length ? onSave(keys) : setError('신청 선택 필요')))}>
        <ul className="pol-rows co-items">
          {REQUESTS.map(([key, name]) => (
            <li key={key}>
              <label>
                <input type="checkbox" checked={keys.includes(key)} onChange={(event) => setKeys(event.target.checked ? [...keys, key] : keys.filter((k) => k !== key))} />
                {name}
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

/** 지금 허용하는 도구. 서버를 제한하지 않으면 모두다 */
export const toolsOf = (server: CompanyServer, allowed: string[] | null) => (allowed === null ? server.tools : server.tools.filter((t) => allowed.includes(t.name)))

/** MCP 서버 하나를 고르고 그 서버에서 허용할 권한을 정한다. 이미 추가한 서버를 열면 권한만 고친다 */
export function ServerForm({ servers, server, allowed, onClose, onSave }: { servers: CompanyServer[]; server?: CompanyServer; allowed: string[] | null; onClose: () => void; onSave: (server: CompanyServer, tools: string[] | null) => void }) {
  const [now, setNow] = useState(server ?? servers[0])
  const [tools, setTools] = useState(server ? toolsOf(server, allowed).map((t) => t.name) : [])
  const [error, setError] = useState('')
  const isAll = tools.length === now.tools.length
  const save = () => {
    if (now.tools.length && !tools.length) return setError('허용할 권한 선택 필요')
    // 도구를 아직 받지 못한 서버는 고를 것이 없고, 제한하지 않던 서버는 그대로 둔다
    onSave(now, !now.tools.length || (isAll && server && allowed === null) ? null : tools)
  }
  return (
    <Dialog title={server ? `${server.name} 권한 수정` : 'MCP 서버 추가'} onClose={onClose}>
      <form className="rail-form" onChange={() => setError('')} onSubmit={saving(save)}>
        {!server && (
          <div className="co-pick co-servers" role="radiogroup" aria-label="서버">
            {servers.map((s) => (
              <label key={s.id}>
                <input type="radio" name="server" checked={s.id === now.id} onChange={() => (setNow(s), setTools([]))} />
                <b>{s.name}</b>
              </label>
            ))}
          </div>
        )}
        {now.tools.length > 0 ? (
          <ul className="pol-rows co-items co-pool" tabIndex={0} aria-label={`${now.name}에서 허용할 권한`}>
            <li>
              <label>
                <input
                  type="checkbox"
                  checked={isAll}
                  ref={(box) => {
                    if (box) box.indeterminate = tools.length > 0 && !isAll
                  }}
                  onChange={() => setTools(isAll ? [] : now.tools.map((t) => t.name))}
                />
                <b>전체</b>
              </label>
            </li>
            {now.tools.map((t) => (
              <li key={t.name}>
                <label title={t.description || undefined}>
                  <input type="checkbox" checked={tools.includes(t.name)} onChange={(event) => setTools(event.target.checked ? [...tools, t.name] : tools.filter((n) => n !== t.name))} />
                  <span>{t.name}</span>
                </label>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted home-empty co-pool">받은 권한 목록 없음</p>
        )}
        <Failure error={error} />
        <Actions name={server ? '수정' : '추가'} onClose={onClose}>
          {server && (
            <button type="button" className="co-delete" onClick={() => onSave(now, [])}>
              빼기
            </button>
          )}
        </Actions>
      </form>
    </Dialog>
  )
}

/** 회사 기준. 고친 것은 위의 적용하기를 눌러야 적용된다 */
export function Rules({ company, draft, canEdit, change }: { company: CompanyPolicy; draft: CompanyBody; canEdit: boolean; change: (more: Partial<CompanyBody>) => void }) {
  const [opened, setOpened] = useState<'items' | 'models' | 'server' | CompanyItem | CompanyServer | null>(null)
  const close = () => setOpened(null)
  const { aliases } = company
  const isOut = (s: CompanyServer) => draft.servers[s.id]?.length === 0
  const rest = company.servers.filter(isOut)
  const items = company.items.filter((i) => draft.items[i.id] !== 'out')
  const save = (more: Partial<CompanyBody>) => {
    change(more)
    close()
  }
  return (
    <section className="card" aria-label="회사 기준">
      <h2>회사 기준</h2>
      <div className="co-rules">
        <div role="group" aria-label="검사 항목">
          <div className="row">
            <h3>검사 항목</h3>
            {canEdit && (
              <button onClick={() => setOpened('items')}>
                <Plus size={16} aria-hidden /> 추가
              </button>
            )}
          </div>
          <ul className="pol-rows" tabIndex={0}>
            {items.length === 0 && <li className="muted">검사 항목 없음</li>}
            {items.map((item) => (
              <li key={item.id}>
                <Name item={item} />
                <b className={draft.items[item.id] === 'always' ? 'co-on' : 'muted'}>{MODE[draft.items[item.id] as keyof typeof MODE]}</b>
                {canEdit && (
                  <button className="icon" aria-label={`${item.name} 수정`} title="수정" onClick={() => setOpened(item)}>
                    <Pencil size={16} aria-hidden />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
        <div role="group" aria-label="AI 모델">
          <div className="row">
            <h3>AI 모델</h3>
            {canEdit && aliases.length > 0 && (
              <button onClick={() => setOpened('models')}>
                <Pencil size={16} aria-hidden /> 수정
              </button>
            )}
          </div>
          <ul className="pol-rows" tabIndex={0}>
            {aliases.length === 0 && <li className="muted">등록된 모델 없음</li>}
            {aliases.map(({ alias }) => {
              const isOff = draft.blocked_aliases.includes(alias)
              return (
                <li key={alias}>
                  <span>{alias}</span>
                  <b className={isOff ? 'co-no' : 'co-on'}>{isOff ? '막기' : '허용'}</b>
                </li>
              )
            })}
          </ul>
        </div>
        <div role="group" aria-label="MCP 서버">
          <div className="row">
            <h3>MCP 서버</h3>
            {canEdit && (
              <button disabled={!rest.length} title={rest.length ? undefined : '등록된 서버 모두 추가됨'} onClick={() => setOpened('server')}>
                <Plus size={16} aria-hidden /> 추가
              </button>
            )}
          </div>
          <ul className="pol-rows" tabIndex={0}>
            {company.servers.every(isOut) && <li className="muted">{company.servers.length ? '허용한 서버 없음' : '등록된 서버 없음'}</li>}
            {company.servers
              .filter((s) => !isOut(s))
              .map((s) => {
                const on = toolsOf(s, draft.servers[s.id])
                return (
                  <li key={s.id}>
                    <span>
                      {s.name}
                      <span className="muted co-tools">{on.map((t) => t.name).join(', ') || '받은 권한 목록 없음'}</span>
                    </span>
                    <b className="co-on">{draft.servers[s.id] === null ? '전체' : `${on.length}/${s.tools.length}`}</b>
                    {canEdit && (
                      <button className="icon" aria-label={`${s.name} 권한 수정`} title="권한 수정" onClick={() => setOpened(s)}>
                        <Pencil size={16} aria-hidden />
                      </button>
                    )}
                  </li>
                )
              })}
          </ul>
        </div>
      </div>
      {opened === 'items' && <ItemPick items={company.items} modes={draft.items} onClose={close} onSave={(next) => save({ items: next })} />}
      {opened === 'models' && <ModelForm aliases={aliases.map(({ alias }) => alias)} blocked={draft.blocked_aliases} onClose={close} onSave={(blocked_aliases) => save({ blocked_aliases })} />}
      {opened === 'server' && <ServerForm servers={rest} allowed={null} onClose={close} onSave={(s, tools) => save({ servers: { ...draft.servers, [s.id]: tools } })} />}
      {typeof opened === 'object' && opened && 'mode' in opened && <ItemEdit item={opened} mode={draft.items[opened.id]} onClose={close} onSave={(mode) => save({ items: { ...draft.items, [opened.id]: mode } })} />}
      {typeof opened === 'object' && opened && 'tools' in opened && <ServerForm servers={[]} server={opened} allowed={draft.servers[opened.id]} onClose={close} onSave={(s, tools) => save({ servers: { ...draft.servers, [s.id]: tools } })} />}
    </section>
  )
}
