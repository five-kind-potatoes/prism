import { Pencil, Plus, Trash2 } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import type { CompanyBody, CompanyItem, CompanyPolicy, CompanyServer, ItemMode } from './consoleApi'
import { ACTS } from './guardExample'
import { Dialog } from './GuardDialogs'
import { can } from './login'
import { MCP_PAGE } from './McpPage'
import { pageLink } from './menu'
import { Failure } from './PolicyDialogs'
import { PickRow, SampleRow, type Samples } from './PolicyFrame'

/** 정책 화면의 목록은 모두 이 모양이다. 제목 옆에 추가, 줄마다 연필과 쓰레기통을 둔다 */
export const ListHead = ({ name, label = name, isPanel, full, onAdd }: { name: string; /** 추가 단추를 읽어 줄 이름 */ label?: string; /** 설정 칸 전체의 제목 */ isPanel?: boolean; /** 더 추가할 수 없는 까닭 */ full?: string | false; /** 없으면 보기만 한다 */ onAdd?: () => void }) => (
  <div className="co-head">
    {isPanel ? <h2>{name}</h2> : <h3>{name}</h3>}
    {onAdd && (
      <button type="button" aria-label={`${label} 추가`} disabled={!!full} title={full || undefined} onClick={onAdd}>
        <Plus size={16} aria-hidden /> 추가
      </button>
    )}
  </div>
)
export const RowButtons = ({ name, locked, onEdit, onRemove }: { name: string; /** 뺄 수 없는 까닭 */ locked?: string | false; onEdit?: () => void; onRemove: () => void }) => (
  <span className="co-buttons">
    {onEdit && (
      <button type="button" className="icon" aria-label={`${name} 수정`} title="수정" onClick={onEdit}>
        <Pencil size={16} aria-hidden />
      </button>
    )}
    <button type="button" className="icon" aria-label={`${name} 빼기`} title={locked || '빼기'} disabled={!!locked} onClick={onRemove}>
      <Trash2 size={16} aria-hidden />
    </button>
  </span>
)
export const NoServer = () => (
  <div className="co-none">
    <span className="muted">등록된 서버 없음</span>
    {can('model.view') && (
      <span className="pol-more">
        <a href={pageLink(MCP_PAGE)}>{can('model.edit') ? 'MCP 서버 등록' : 'MCP 게이트웨이'}</a>
      </span>
    )}
  </div>
)

const MODE: Record<Exclude<ItemMode, 'out'>, string> = { always: '항상 검사', team: '팀에서 선택' }
const Actions = ({ name, onClose }: { name: string; onClose: () => void }) => (
  <div className="security-actions">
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
  const toggleAll = (mine: CompanyItem[], isAll: boolean) => setNow({ ...now, ...Object.fromEntries(mine.filter((i) => isAll || !isIn(i.id)).map((i) => [i.id, isAll ? 'out' : 'always'] as const)) })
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
                return (
                  <li key={name}>
                    <label>
                      <input
                        type="checkbox"
                        aria-label={name}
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
                return (
                  <li key={item.id}>
                    <label>
                      <input type="checkbox" aria-label={item.name} checked={isIn(item.id)} onChange={(event) => setNow({ ...now, [item.id]: event.target.checked ? 'always' : 'out' })} />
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

/** 검사 항목 하나의 적용 방식을 바꾼다 */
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
        <Actions name="수정" onClose={onClose} />
      </form>
    </Dialog>
  )
}

const LAST_MODEL = '모델 1개 이상 허용 필요'
/** AI 모델 하나를 허용하거나 막는다. 막으면 회사 기준의 목록에서 빠진다 */
function ModelEdit({ alias, isLast, onClose, onSave }: { alias: string; isLast: boolean; onClose: () => void; onSave: (isOff: boolean) => void }) {
  const [isOff, setIsOff] = useState(false)
  return (
    <Dialog title="AI 모델 수정" onClose={onClose}>
      <form className="rail-form" onSubmit={saving(() => onSave(isOff))}>
        <ul className="pol-rows co-items">
          <li>
            <span>{alias}</span>
            <select aria-label={`${alias} 허용`} value={isOff ? 'off' : 'on'} onChange={(event) => setIsOff(event.target.value === 'off')}>
              <option value="on">허용</option>
              <option value="off" disabled={isLast}>
                막기
              </option>
            </select>
          </li>
        </ul>
        <Actions name="수정" onClose={onClose} />
      </form>
    </Dialog>
  )
}

/** 이미 등록된 것에서 골라 넣는다. 넣은 것은 체크되어 있다 */
export function PickForm<T extends string | number>({ title, rows, picked, needed, onClose, onSave }: { title: string; rows: { id: T; name: string; note?: string }[]; picked: T[]; /** 하나도 안 고르면 보일 글. 없으면 비워도 된다 */ needed?: string; onClose: () => void; onSave: (ids: T[]) => void }) {
  const [ids, setIds] = useState(picked)
  const [error, setError] = useState('')
  return (
    <Dialog title={title} onClose={onClose}>
      <form className="rail-form" onChange={() => setError('')} onSubmit={saving(() => (needed && !ids.length ? setError(needed) : onSave(ids)))}>
        <ul className="pol-rows co-items" tabIndex={0}>
          {rows.map(({ id, name, note }) => (
            <li key={id}>
              <label>
                <input type="checkbox" aria-label={name} checked={ids.includes(id)} onChange={(event) => setIds(event.target.checked ? [...ids, id] : ids.filter((other) => other !== id))} />
                <span>
                  {name}
                  {note && <span className="muted">{note}</span>}
                </span>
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

/** 전자결재를 거칠 신청 */
export const REQUESTS = [
  ['approves_budget', '예산 신청'],
  ['approves_exception', '보안 예외 신청'],
] as const
export type RequestKey = (typeof REQUESTS)[number][0]

/** 지금 허용하는 도구. 서버를 제한하지 않으면 모두다 */
export const toolsOf = (server: CompanyServer, allowed: string[] | null) => (allowed === null ? server.tools : server.tools.filter((t) => allowed.includes(t.name)))

/** MCP 서버 하나를 고르고 그 서버에서 허용할 권한을 정한다. 이미 추가한 서버를 열면 권한만 고친다 */
export function ServerForm({ servers, server, usable, allowed, onClose, onSave }: { /** 접근 권한에서 막은 도구를 뺀 서버 */ usable: CompanyServer[]; servers: CompanyServer[]; server?: CompanyServer; allowed: string[] | null; onClose: () => void; onSave: (server: CompanyServer, tools: string[] | null) => void }) {
  const [now, setNow] = useState(server ?? servers[0])
  const [tools, setTools] = useState(server ? toolsOf(server, allowed).map((t) => t.name) : [])
  const [error, setError] = useState('')
  const isAll = tools.length === now.tools.length
  const isBlocked = (name: string) => usable.find((s) => s.id === now.id)?.allowed?.includes(name) === false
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
                {isBlocked(t.name) && <b className="muted">접근 권한에서 막음</b>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted home-empty co-pool">받은 권한 목록 없음</p>
        )}
        <Failure error={error} />
        <Actions name={server ? '수정' : '추가'} onClose={onClose} />
      </form>
    </Dialog>
  )
}

/** 회사 기준 가운데 고른 것 하나의 설정. 고친 것은 위의 적용하기를 눌러야 적용된다 */
export function Rules({ show, company, usable, draft, canEdit, change, trial, sampleOf, model, onModel }: { /** 시험 질문. 줄을 누르면 예시가 들어간다 */ trial: Samples; sampleOf: (itemId: number) => string[]; /** 시험할 모델 */ model: string | undefined; onModel: (alias: string) => void; show: 'items' | 'models' | 'servers'; company: CompanyPolicy; /** 접근 권한에서 막은 도구를 뺀 서버 */ usable: CompanyServer[]; draft: CompanyBody; canEdit: boolean; change: (more: Partial<CompanyBody>) => void }) {
  const [adding, setAdding] = useState<'items' | 'models' | 'server' | null>(null)
  const [item, setItem] = useState<CompanyItem | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [server, setServer] = useState<CompanyServer | null>(null)
  const close = () => {
    setAdding(null)
    setItem(null)
    setEditing(null)
    setServer(null)
  }
  const save = (more: Partial<CompanyBody>) => {
    change(more)
    close()
  }
  const isOut = (s: CompanyServer) => draft.servers[s.id]?.length === 0
  const items = company.items.filter((i) => draft.items[i.id] !== 'out')
  const aliases = company.aliases.map(({ alias }) => alias)
  const models = aliases.filter((alias) => !draft.blocked_aliases.includes(alias))
  const servers = company.servers.filter((s) => !isOut(s))
  const setMode = (id: number, mode: ItemMode) => save({ items: { ...draft.items, [id]: mode } })
  const block = (alias: string) => save({ blocked_aliases: [...draft.blocked_aliases, alias] })
  const allow = (s: CompanyServer, tools: string[] | null) => save({ servers: { ...draft.servers, [s.id]: tools } })
  const add = (what: typeof adding) => (canEdit ? () => setAdding(what) : undefined)
  return (
    <>
      {show === 'items' && (
        <>
        <ListHead isPanel name="검사 항목 설정" label="검사 항목" full={!company.items.length && '등록된 검사 항목 없음'} onAdd={add('items')} />
        <ul className="pol-rows" tabIndex={0} aria-label="검사 항목">
          {items.length === 0 && <li className="muted">검사 항목 없음</li>}
          {items.map((i) => (
            <SampleRow key={i.id} name={i.name} note={ACTS[i.action]} trial={trial} samples={sampleOf(i.id)} state={<b className={draft.items[i.id] === 'always' ? 'co-on' : 'muted'}>{MODE[draft.items[i.id] as keyof typeof MODE]}</b>}>
              {canEdit && <RowButtons name={i.name} onEdit={() => setItem(i)} onRemove={() => setMode(i.id, 'out')} />}
            </SampleRow>
          ))}
        </ul>
        </>
      )}
      {show === 'models' && (
        <>
        <ListHead isPanel name="AI 모델 설정" label="AI 모델" full={models.length === aliases.length && (aliases.length ? '등록된 모델 모두 추가됨' : '등록된 모델 없음')} onAdd={add('models')} />
        <ul className="pol-rows" tabIndex={0} aria-label="AI 모델">
          {models.length === 0 && <li className="muted">{aliases.length ? '허용한 모델 없음' : '등록된 모델 없음'}</li>}
          {models.map((alias) => (
            <PickRow key={alias} name={alias} isOn={alias === model} title="이 모델로 시험" onPick={() => onModel(alias)} state={<b className="co-on">허용</b>}>
              {canEdit && <RowButtons name={alias} locked={models.length === 1 && LAST_MODEL} onEdit={() => setEditing(alias)} onRemove={() => block(alias)} />}
            </PickRow>
          ))}
        </ul>
        </>
      )}
      {show === 'servers' && (
        <>
        <ListHead isPanel name="MCP 서버 설정" label="MCP 서버" full={servers.length === company.servers.length && (servers.length ? '등록된 서버 모두 추가됨' : '등록된 서버 없음')} onAdd={add('server')} />
        <ul className="pol-rows" tabIndex={0} aria-label="MCP 서버">
          {servers.length === 0 && <li>{company.servers.length ? <span className="muted">허용한 서버 없음</span> : <NoServer />}</li>}
          {servers.map((s) => {
            const free = usable.find(({ id }) => id === s.id)!.allowed
            const on = toolsOf(s, draft.servers[s.id]).filter((t) => free === null || free.includes(t.name))
            return (
              <li key={s.id}>
                <span>
                  {s.name}
                  <span className="muted co-tools">{on.map((t) => t.name).join(', ') || (s.tools.length ? 'MCP 게이트웨이 접근 권한 없음' : '받은 권한 목록 없음')}</span>
                </span>
                <b className="co-on">{draft.servers[s.id] === null && on.length === s.tools.length ? '전체' : `${on.length}/${s.tools.length}`}</b>
                {canEdit && <RowButtons name={s.name} onEdit={() => setServer(s)} onRemove={() => allow(s, [])} />}
              </li>
            )
          })}
        </ul>
        </>
      )}
      {adding === 'items' && <ItemPick items={company.items} modes={draft.items} onClose={close} onSave={(next) => save({ items: next })} />}
      {adding === 'models' && <PickForm title="AI 모델 추가" rows={aliases.map((alias) => ({ id: alias, name: alias }))} picked={models} needed={LAST_MODEL} onClose={close} onSave={(on) => save({ blocked_aliases: aliases.filter((alias) => !on.includes(alias)) })} />}
      {adding === 'server' && <ServerForm servers={company.servers.filter(isOut)} usable={usable} allowed={null} onClose={close} onSave={allow} />}
      {item && <ItemEdit item={item} mode={draft.items[item.id]} onClose={close} onSave={(mode) => setMode(item.id, mode)} />}
      {editing && <ModelEdit alias={editing} isLast={models.length === 1} onClose={close} onSave={(isOff) => (isOff ? block(editing) : close())} />}
      {server && <ServerForm servers={[]} server={server} usable={usable} allowed={draft.servers[server.id]} onClose={close} onSave={allow} />}
    </>
  )
}
