import { ArrowDown, ArrowUp, ChevronRight, ChevronsUpDown, ListChecks, Pencil, Plus, TextSearch, Trash2, X } from 'lucide-react'
import { Fragment, useState } from 'react'
import { consoleApi, type GuardrailMember, type SavedGuardrail } from './consoleApi'
import { actsFor, AddItems, Dialog, ItemForm, NewGuard, type Picked, PickItems, TryDialog } from './GuardDialogs'
import { type Act, ACTS, HOWS, type Item, itemBody, itemOf, type Member, POLICIES } from './guardExample'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { pageLink } from './menu'
import { useToast } from './SecurityDialog'

/** 이름을 붙인 묶음. 항목은 번호와 처리만 갖고, 찾는 값은 검사 항목에 있다 */
type Guard = { id: number; name: string; version: number; items: Picked[] }
const guardOf = ({ items, ...guard }: SavedGuardrail): Guard => ({ ...guard, items: items.map(({ id, action }) => ({ id, act: action })) })
const memberBody = (items: Picked[]): GuardrailMember[] => items.map(({ id, act }) => ({ id, action: act }))
/** 담은 항목에 이름과 찾는 값을 붙인다 */
const membersOf = (picked: Picked[], items: Item[]): Member[] =>
  picked.flatMap(({ id, act }) => {
    const item = items.find((i) => i.id === id)
    return item ? [{ ...item, act }] : []
  })
// 정책 화면이 생기기 전에는 모든 팀에 적용한다
const TEAMS = POLICIES.reduce((sum, { teams }) => sum + teams.length, 0)

/** 가드레일 하나에 항목을 담고 처리를 정한다. 저장하기 전에는 바뀌지 않고, 저장할 때 사유를 받는다 */
function Detail({
  guard,
  names,
  items,
  onSave,
  onDelete,
}: {
  guard: Guard
  /** 다른 가드레일의 이름 */
  names: string[]
  items: Item[]
  onSave: (g: Guard, reason: string) => Promise<void>
  onDelete: () => Promise<void>
}) {
  const [draft, setDraft] = useState(guard)
  const [open, setOpen] = useState<'pick' | 'try' | null>(null)
  const [why, setWhy] = useState('')
  const { isSending, error, setError, send } = useSend()
  const [isNaming, setIsNaming] = useState(false)
  const [isAsking, setIsAsking] = useState(false)
  const members = membersOf(draft.items, items)
  const change = (more: Partial<Guard>) => {
    setError('')
    setDraft({ ...draft, ...more })
  }
  const nameOf = (id: number) => items.find((i) => i.id === id)?.name ?? '지워진 항목'
  const oldAct = (id: number) => guard.items.find((o) => o.id === id)?.act
  const changes = [
    draft.name !== guard.name && '이름',
    ...draft.items.filter((i) => !oldAct(i.id)).map((i) => `${nameOf(i.id)} 추가`),
    ...guard.items.filter((o) => !draft.items.some((i) => i.id === o.id)).map((o) => `${nameOf(o.id)} 빼기`),
    ...draft.items.filter((i) => oldAct(i.id) && oldAct(i.id) !== i.act).map((i) => `${nameOf(i.id)} 변경`),
  ].filter(Boolean)
  function save() {
    const n = draft.name.trim()
    if (!n) return setError('이름 입력 필요')
    if (names.includes(n)) return setError('같은 이름 있음')
    if (!why.trim()) return setError('사유 입력 필요')
    void send(() => onSave({ ...draft, name: n }, why.trim()))
  }
  return (
    <section className="card rail-detail" id="rail-detail" aria-label={`${guard.name} 자세히`}>
      <div className="card-head">
        {isNaming ? (
          <input
            id="rail-rename"
            className="rail-rename"
            aria-label="가드레일 이름"
            autoFocus
            maxLength={20}
            value={draft.name}
            onChange={(e) => change({ name: e.target.value })}
            onBlur={() => setIsNaming(false)}
            onKeyDown={(e) => e.key === 'Enter' && setIsNaming(false)}
          />
        ) : (
          <h2 className="rail-title">
            {draft.name || '이름 없음'}
            <button className="icon" aria-label="이름 바꾸기" title="이름 바꾸기" onClick={() => setIsNaming(true)}>
              <Pencil size={15} aria-hidden />
            </button>
          </h2>
        )}
        <button className="icon" aria-label="가드레일 지우기" title="가드레일 지우기" onClick={() => setIsAsking(true)}>
          <Trash2 size={16} aria-hidden />
        </button>
      </div>
      {isAsking && (
        <p className="notice danger rail-ask">
          <span>지우면 모든 팀의 검사에서 바로 빠짐. 되돌릴 수 없음</span>
          <button onClick={() => setIsAsking(false)}>취소</button>
          <button className="reject" disabled={isSending} onClick={() => void send(onDelete)}>
            지우기
          </button>
        </p>
      )}
      <div className="row">
        <h3>
          항목 <span className="muted">{draft.items.length}</span>
        </h3>
        <span className="rail-buttons">
          <button disabled={!draft.items.length} onClick={() => setOpen('try')}>
            <TextSearch size={16} aria-hidden /> 문장 시험
          </button>
          <button onClick={() => setOpen('pick')}>
            <ListChecks size={16} aria-hidden /> 항목 고르기
          </button>
        </span>
      </div>
      <ul className="rows rail-items" tabIndex={0} aria-label="항목 목록">
        {members.map((i) => (
          <li key={i.id}>
            <b>{i.name}</b>
            <select
              aria-label={`${i.name} 처리`}
              value={i.act}
              onChange={(e) => change({ items: draft.items.map((o) => (o.id === i.id ? { ...o, act: e.target.value as Act } : o)) })}
            >
              {actsFor(i.how).map((a) => (
                <option key={a} value={a}>
                  {ACTS[a]}
                </option>
              ))}
            </select>
            <button className="icon" aria-label={`${i.name} 빼기`} title="빼기" onClick={() => change({ items: draft.items.filter((o) => o.id !== i.id) })}>
              <X size={16} aria-hidden />
            </button>
          </li>
        ))}
        {!draft.items.length && <li className="muted home-empty rail-none">항목 없음</li>}
      </ul>
      <h3 className="rail-second">
        적용 중인 정책 <span className="muted">{POLICIES.length}</span>
      </h3>
      <ul className="rows rail-policies" tabIndex={0} aria-label="적용 중인 정책 목록">
        {POLICIES.map((p) => (
          <li key={p.id}>
            {/* 정책 화면이 생기면 그 정책의 편집 화면으로 바로 보낸다 */}
            <a href={pageLink('정책/정책관리')} title={`${p.name} 편집`}>
              <b>{p.name}</b>
              <span className="muted">{p.teams.join(', ')}</span>
              <ChevronRight size={16} aria-hidden />
            </a>
          </li>
        ))}
      </ul>
      {changes.length > 0 && (
        <form
          className="rail-save"
          onSubmit={(e) => {
            e.preventDefault()
            save()
          }}
        >
          <p>
            {changes.slice(0, 3).join(', ')}
            {changes.length > 3 && ` 외 ${changes.length - 3}건`}
          </p>
          <label>
            사유
            <input
              id="rail-why"
              maxLength={100}
              value={why}
              onChange={(e) => {
                setError('')
                setWhy(e.target.value)
              }}
            />
          </label>
          <button
            type="button"
            onClick={() => {
              setDraft(guard)
              setWhy('')
              setError('')
            }}
          >
            취소
          </button>
          <button className="primary" disabled={isSending}>
            저장
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="over small">
          {error}
        </p>
      )}
      {open === 'try' && <TryDialog name={draft.name} items={members} onClose={() => setOpen(null)} />}
      {open === 'pick' && (
        <PickItems
          name={draft.name}
          items={items}
          old={draft.items}
          onClose={() => setOpen(null)}
          onPick={(list) => {
            change({ items: list })
            setOpen(null)
          }}
        />
      )}
    </section>
  )
}

type Row = Item & { users: string }
const exampleOf = (i: Item) => [i.body, i.more].filter(Boolean).join(', ')
const howOf = (i: Item) => (i.built ? '기본 제공' : HOWS[i.how][0])
const WEEK = '최근 7일'
/** 표의 칸. 이름을 누르면 value로 정렬한다 */
const COLUMNS: { name: string; value: (i: Row) => string | number }[] = [
  { name: '항목명', value: (i) => i.name },
  { name: '예시', value: exampleOf },
  { name: '찾는 방법', value: howOf },
  { name: '카테고리', value: (i) => i.category },
  { name: '가드레일', value: (i) => i.users },
  { name: WEEK, value: (i) => i.week },
]
/** 검사 항목을 만들고 고치는 곳. 고치면 담은 가드레일 모두에 바로 적용된다 */
function Items({ items, guards, onDone }: { items: Item[]; guards: Guard[]; onDone: (message: string) => void }) {
  const [open, setOpen] = useState<'add' | Item | null>(null)
  const [asking, setAsking] = useState(0) // 지울지 묻고 있는 항목
  const { isSending, error, setError, send } = useSend()
  const usersOf = (id: number) => guards.filter((g) => g.items.some((i) => i.id === id)).map((g) => g.name)
  // 처음에는 서버가 준 순서(기본 제공 항목 먼저)로 보인다
  const [sort, setSort] = useState<{ column: number; isDown: boolean }>({ column: -1, isDown: false })
  const rows: Row[] = items.map((i) => ({ ...i, users: usersOf(i.id).join(', ') }))
  const value = COLUMNS[sort.column]?.value
  if (value) rows.sort((a, b) => String(value(a)).localeCompare(String(value(b)), 'ko', { numeric: true }) * (sort.isDown ? -1 : 1))
  const done = (message: string) => {
    setOpen(null)
    setAsking(0)
    onDone(message)
  }
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          검사 항목 <span className="muted">{items.length}</span>
        </h2>
        <button onClick={() => setOpen('add')}>
          <Plus size={16} aria-hidden /> 검사 항목 추가
        </button>
      </div>
      <table className="usage-table rail-library">
        <thead>
          <tr className="small muted">
            {COLUMNS.map(({ name }, n) => (
              <th key={name} aria-sort={sort.column !== n ? undefined : sort.isDown ? 'descending' : 'ascending'}>
                <button onClick={() => setSort({ column: n, isDown: sort.column === n ? !sort.isDown : name === WEEK })}>
                  {name}
                  {sort.column !== n ? (
                    <ChevronsUpDown size={13} aria-hidden />
                  ) : sort.isDown ? (
                    <ArrowDown size={13} aria-hidden />
                  ) : (
                    <ArrowUp size={13} aria-hidden />
                  )}
                </button>
              </th>
            ))}
            <th aria-label="고치기와 지우기" />
          </tr>
        </thead>
        <tbody>
          {rows.map((i) => (
            <Fragment key={i.id}>
              <tr>
                <th scope="row">{i.name}</th>
                <td className="one-line" title={exampleOf(i)}>
                  {exampleOf(i)}
                </td>
                <td>{howOf(i)}</td>
                <td>{i.category}</td>
                <td className={i.users ? '' : 'muted'}>{i.users || '없음'}</td>
                <td data-label={WEEK}>{i.week}건</td>
                <td>
                  <span className="rail-tools">
                    <button className="icon" aria-label={`${i.name} 고치기`} title="고치기" onClick={() => setOpen(i)}>
                      <Pencil size={15} aria-hidden />
                    </button>
                    {!i.built && (
                      <button
                        className="icon"
                        aria-label={`${i.name} 지우기`}
                        title={i.users ? '가드레일에서 먼저 빼기 필요' : '지우기'}
                        disabled={!!i.users}
                        onClick={() => {
                          setError('')
                          setAsking(i.id)
                        }}
                      >
                        <Trash2 size={15} aria-hidden />
                      </button>
                    )}
                  </span>
                </td>
              </tr>
              {asking === i.id && (
                <tr className="rail-asking">
                  <td colSpan={COLUMNS.length + 1}>
                    <p className="notice danger rail-ask">
                      <span>{error || `${i.name} 삭제. 되돌릴 수 없음`}</span>
                      <button onClick={() => setAsking(0)}>취소</button>
                      <button
                        className="reject"
                        disabled={isSending}
                        onClick={() =>
                          void send(async () => {
                            await consoleApi.deleteItem(i.id)
                            done(`${i.name} 삭제 완료`)
                          })
                        }
                      >
                        지우기
                      </button>
                    </p>
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
      {open === 'add' && (
        <AddItems
          items={items}
          onClose={() => setOpen(null)}
          onAdd={async (list) => {
            await consoleApi.createItems(list.map(itemBody))
            done(`${list.length === 1 ? list[0].name : `${list.length}개`} 추가 완료`)
          }}
        />
      )}
      {open && open !== 'add' && (
        <Dialog title={`${open.name} 고치기`} onClose={() => setOpen(null)}>
          <ItemForm
            item={open}
            items={items}
            users={usersOf(open.id)}
            onClose={() => setOpen(null)}
            onSave={async (i, reason) => {
              await consoleApi.saveItem(i.id, { ...itemBody(i), version: i.version, reason })
              done('저장 완료 · 작업 기록에 저장')
            }}
          />
        </Dialog>
      )}
    </section>
  )
}

const load = async () => {
  const [guards, items] = await Promise.all([consoleApi.guardrails(), consoleApi.guardrailItems()])
  return { guards: guards.map(guardOf), items: items.map(itemOf) }
}
/** 가드레일 탭에서는 항목을 묶고, 검사 항목 탭에서는 항목을 만들고 고친다. 어느 정책에 쓸지는 정책 화면에서 정하고, 여기서는 보여주기만 한다 */
export function GuardPage() {
  const loaded = useLoad(load)
  const { guards, items } = loaded.data ?? { guards: [], items: [] }
  const [isItems, setIsItems] = useState(false)
  const [picked, setPicked] = useState(0)
  const [open, setOpen] = useState<'new' | null>(null)
  const [toast, setToast] = useToast()
  const guard = guards.find((g) => g.id === picked) ?? guards[0]
  const select = (id: number) => {
    setPicked(id)
    if (matchMedia('(max-width: 1000px)').matches) setTimeout(() => document.getElementById('rail-detail')?.scrollIntoView({ block: 'start' }))
  }
  return (
    <>
      <p className="notice info">저장하면 모든 팀의 질문 검사에 바로 적용. AI 판단은 아직 미실행, 적용 중인 정책은 예시.</p>
      <div className="tabs action-tabs" role="group" aria-label="화면 고르기">
        <button aria-pressed={!isItems} onClick={() => setIsItems(false)}>
          가드레일
        </button>
        <button aria-pressed={isItems} onClick={() => setIsItems(true)}>
          검사 항목
        </button>
      </div>
      {(!loaded.data || loaded.error) && <Waiting {...loaded} />}
      {loaded.data && isItems && (
        <Items
          items={items}
          guards={guards}
          onDone={(message) => {
            loaded.retry()
            setToast(message)
          }}
        />
      )}
      {/* 저장하지 않은 내용이 남도록, 다른 탭을 보는 동안에도 지우지 않고 숨긴다 */}
      {loaded.data && (
        <div className="rail-split" hidden={isItems}>
          <section className="card rail-list">
            <div className="card-head">
              <h2>
                가드레일 <span className="muted">{guards.length}</span>
              </h2>
            </div>
            <ul className="rail-rows">
              {guards.map((g) => {
                return (
                  <li key={g.id}>
                    <button className="rail-group" aria-pressed={g.id === guard?.id} onClick={() => select(g.id)}>
                      <b>{g.name}</b>
                      <span className="muted">
                        {membersOf(g.items, items)
                          .slice(0, 3)
                          .map((i) => i.name)
                          .join(', ') || '항목 없음'}
                        {g.items.length > 3 && ` 외 ${g.items.length - 3}`}
                      </span>
                      <span className="small muted">
                        {TEAMS}/{TEAMS}팀 적용 중
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
            <button className="rail-new" onClick={() => setOpen('new')}>
              <Plus size={16} aria-hidden /> 새 가드레일
            </button>
          </section>
          {guard && (
            <Detail
              key={`${guard.id}-${guard.version}`}
              guard={guard}
              names={guards.filter((g) => g.id !== guard.id).map((g) => g.name)}
              items={items}
              onSave={async ({ id, name, version, items: picked }, reason) => {
                await consoleApi.saveGuardrail(id, { name, version, items: memberBody(picked), reason })
                loaded.retry()
                setToast('저장 완료 · 작업 기록에 저장')
              }}
              onDelete={async () => {
                await consoleApi.deleteGuardrail(guard.id)
                loaded.retry()
                setToast(`${guard.name} 삭제 완료`)
              }}
            />
          )}
        </div>
      )}
      {open === 'new' && (
        <NewGuard
          names={guards.map((g) => g.name)}
          items={items}
          onClose={() => setOpen(null)}
          onSave={async (name, picked) => {
            const { id } = await consoleApi.createGuardrail(name, memberBody(picked))
            loaded.retry()
            setPicked(id)
            setOpen(null)
            setToast(`${name} 생성 완료`)
          }}
        />
      )}
      {toast}
    </>
  )
}
