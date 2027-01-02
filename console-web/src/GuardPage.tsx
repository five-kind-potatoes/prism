import { ArrowDown, ArrowUp, ChevronRight, ChevronsUpDown, Pencil, Plus, Trash2, Upload } from 'lucide-react'
import { useState } from 'react'
import { type BuiltIn, consoleApi, type GuardrailMember, type SavedGuardrail, type SavedPolicy } from './consoleApi'
import { actsFor, AddItems, DeleteDialog, Dialog, FileForm, ItemForm, NewGuard, OFF, type Picked, PickItems, TryCard } from './GuardDialogs'
import { type Act, ACTS, HOWS, type Item, itemBody, itemOf, type Member, sampleOf } from './guardExample'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { pageLink } from './menu'
import { canAdd, hasGuard, isCompanyGuard, POLICY_PAGE } from './policyText'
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
const nameAll = (list: Item[]) => (list.length === 1 ? list[0].name : `검사 대상 ${list.length}종`)
const toggle = (ids: number[], id: number, isOn: boolean) => (isOn ? [...ids, id] : ids.filter((other) => other !== id))

/** 가드레일 하나에 항목을 담고 처리를 정한다. 저장하기 전에는 바뀌지 않고, 저장할 때 사유를 받는다 */
function Detail({
  guard,
  policies,
  names,
  items,
  sentence,
  onSentence,
  onItem,
  onSave,
  onDelete,
}: {
  guard: Guard
  /** 이 가드레일을 쓰는 켜진 정책 */
  policies: SavedPolicy[]
  /** 다른 가드레일의 이름 */
  names: string[]
  items: Item[]
  /** 문장 시험에 직접 적은 글. 없으면 담은 검사 대상의 예시를 보인다 */
  sentence: string | null
  onSentence: (text: string) => void
  /** 이 탭에 머문 채 고치는 창을 연다 */
  onItem: (id: number) => void
  onSave: (g: Guard, reason: string) => Promise<void>
  onDelete: (reason: string) => Promise<void>
}) {
  const [draft, setDraft] = useState(guard)
  const [open, setOpen] = useState<'pick' | 'drop' | null>(null)
  const [why, setWhy] = useState('')
  const { isSending, error, setError, send } = useSend()
  const [isNaming, setIsNaming] = useState(false)
  const [isAsking, setIsAsking] = useState(false)
  const [checked, setChecked] = useState<number[]>([]) // 한꺼번에 뺄 검사 대상
  const members = membersOf(draft.items, items)
  const dropped = members.filter((i) => checked.includes(i.id))
  const rest = draft.items.filter((o) => !checked.includes(o.id))
  const change = (more: Partial<Guard>) => {
    setError('')
    setDraft({ ...draft, ...more })
  }
  const nameOf = (id: number) => items.find((i) => i.id === id)?.name ?? '지워진 대상'
  const oldAct = (id: number) => guard.items.find((o) => o.id === id)?.act
  const changes = [
    draft.name !== guard.name && '이름',
    ...draft.items.filter((i) => !oldAct(i.id)).map((i) => `${nameOf(i.id)} 추가`),
    ...guard.items.filter((o) => !draft.items.some((i) => i.id === o.id)).map((o) => `${nameOf(o.id)} 빼기`),
    ...draft.items.filter((i) => oldAct(i.id) && oldAct(i.id) !== i.act).map((i) => `${nameOf(i.id)} 변경`),
  ].filter(Boolean)
  function drop() {
    if (dropped.some((i) => oldAct(i.id))) return setOpen('drop')
    // 아직 저장하지 않은 것만 골랐으면 사유 없이 뺀다
    change({ items: rest })
    setChecked([])
  }
  function save() {
    const n = draft.name.trim()
    if (!n) return setError('이름 입력 필요')
    if (names.includes(n)) return setError('같은 이름 있음')
    if (!why.trim()) return setError('사유 입력 필요')
    void send(() => onSave({ ...draft, name: n }, why.trim()))
  }
  return (
    <>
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
          <DeleteDialog name={guard.name} onClose={() => setIsAsking(false)} onDelete={onDelete}>
            <p>적용 중인 팀의 검사에서 바로 빠짐. 되돌릴 수 없음</p>
            <p>담은 검사 대상은 그대로 남음</p>
          </DeleteDialog>
        )}
        <div className="row">
          <label className="rail-all">
            <input
              type="checkbox"
              aria-label="검사 대상 전체 선택"
              disabled={!members.length}
              checked={members.length > 0 && members.every((i) => checked.includes(i.id))}
              onChange={(e) => setChecked(e.target.checked ? members.map((i) => i.id) : [])}
            />
            <h3>
              검사 대상 <span className="muted">{draft.items.length}종</span>
            </h3>
          </label>
          {dropped.length > 0 ? (
            <button className="danger" onClick={drop}>
              <Trash2 size={16} aria-hidden /> {dropped.length}종 빼기
            </button>
          ) : (
            <button onClick={() => setOpen('pick')}>
              <Plus size={16} aria-hidden /> 검사 대상 추가
            </button>
          )}
        </div>
        <ul className="rows rail-items" tabIndex={0} aria-label="검사 대상 목록">
          {members.map((i) => (
            <li key={i.id}>
              <input
                type="checkbox"
                aria-label={`${i.name} 선택`}
                checked={checked.includes(i.id)}
                onChange={(e) => setChecked(toggle(checked, i.id, e.target.checked))}
              />
              <button className="rail-name" title={`${i.name} 고치기`} onClick={() => onItem(i.id)}>
                {i.name}
                {i.isOff && OFF}
              </button>
              <select
                aria-label={`${i.name} 처리`}
                value={i.act}
                onChange={(e) => change({ items: draft.items.map((o) => (o.id === i.id ? { ...o, act: e.target.value as Act } : o)) })}
              >
                {actsFor(i).map((a) => (
                  <option key={a} value={a}>
                    {ACTS[a]}
                  </option>
                ))}
              </select>
            </li>
          ))}
          {!draft.items.length && <li className="muted home-empty rail-none">검사 대상 없음</li>}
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
                setChecked([])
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
        <div className="row rail-second">
          <h3>
            적용 중인 정책 <span className="muted">{policies.length}</span>
          </h3>
          {can('policy.edit') && (
            <button onClick={() => location.assign(pageLink(POLICY_PAGE))}>
              <Plus size={16} aria-hidden /> 정책 추가
            </button>
          )}
        </div>
        <ul className="rows rail-policies" tabIndex={0} aria-label="적용 중인 정책 목록">
          {policies.map((p) => (
            <li key={p.id}>
              {can('policy.view') ? (
                <a href={pageLink(POLICY_PAGE, p.id)} title={`${p.name} 편집`}>
                  <b>{p.name}</b>
                  <ChevronRight size={16} aria-hidden />
                </a>
              ) : (
                <b>{p.name}</b>
              )}
            </li>
          ))}
        </ul>
        {open === 'drop' && (
          <DeleteDialog
            name={nameAll(dropped)}
            verb="빼기"
            onClose={() => setOpen(null)}
            onDelete={(reason) => onSave({ ...draft, name: draft.name.trim(), items: rest }, reason)}
          >
            <p>{dropped.map((i) => i.name).join(', ')}</p>
            <p>적용 중인 팀의 {guard.name} 검사에서 바로 빠짐</p>
            {changes.length > 0 && <p>함께 저장: {changes.join(', ')}</p>}
          </DeleteDialog>
        )}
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
      <TryCard name={draft.name} items={members} text={sentence ?? sampleOf(members)} onText={onSentence} />
    </>
  )
}

const usersOf = (guards: Guard[], id: number) => guards.filter((g) => g.items.some((i) => i.id === id)).map((g) => g.name)
/** 검사 항목 하나를 고치는 창. 두 탭에서 같이 쓴다 */
function EditItem({
  item,
  items,
  guards,
  onClose,
  onDone,
}: {
  item: Item
  items: Item[]
  guards: Guard[]
  onClose: () => void
  onDone: (message: string) => void
}) {
  return (
    <Dialog title={`${item.name} 고치기`} onClose={onClose}>
      <ItemForm
        item={item}
        items={items}
        users={usersOf(guards, item.id)}
        onClose={onClose}
        onSave={async (i, reason) => {
          await consoleApi.saveItem(i.id, { ...itemBody(i), version: i.version, reason })
          onDone('저장 완료 · 작업 기록에 저장')
        }}
      />
    </Dialog>
  )
}

type Row = Item & { users: string }
const exampleOf = (i: Item) => [i.body, i.more].filter(Boolean).join(', ')
/** 서버는 기본 제공 항목을 모두 shape로 저장해, 게이트웨이가 실제로 찾는 방법을 적는다. AI 모델은 우리가 학습한 모델이고 아직 실행하지 않는 AI 판단과 다르다 */
const BUILT_HOW: Partial<Record<BuiltIn, string>> = {
  email: HOWS.regex[0],
  key: HOWS.regex[0],
  password: HOWS.regex[0],
  name: 'AI 모델',
  address: 'AI 모델',
  confidential: 'AI 모델',
}
const howOf = (i: Item) => (i.built && BUILT_HOW[i.built]) || HOWS[i.how][0]
const WEEK = '최근 7일'
/** 표의 칸. 이름을 누르면 value로 정렬한다 */
const COLUMNS: { name: string; value: (i: Row) => string | number }[] = [
  { name: '대상 이름', value: (i) => i.name },
  { name: '예시', value: exampleOf },
  { name: '찾는 방법', value: howOf },
  { name: '카테고리', value: (i) => i.category },
  { name: '가드레일', value: (i) => i.users },
  { name: WEEK, value: (i) => i.week },
]
/** 검사 항목을 만들고 고치는 곳. 고치면 담은 가드레일 모두에 바로 적용된다 */
function Items({ items, guards, onDone }: { items: Item[]; guards: Guard[]; onDone: (message: string) => void }) {
  const [open, setOpen] = useState<'add' | 'file' | Item | null>(null)
  const [checked, setChecked] = useState<number[]>([]) // 한꺼번에 지울 항목
  const [isAsking, setIsAsking] = useState(false)
  // 처음에는 서버가 준 순서(기본 제공 항목 먼저)로 보인다
  const [sort, setSort] = useState<{ column: number; isDown: boolean }>({ column: -1, isDown: false })
  const rows: Row[] = items.map((i) => ({ ...i, users: usersOf(guards, i.id).join(', ') }))
  const dropped = rows.filter((i) => checked.includes(i.id))
  const value = COLUMNS[sort.column]?.value
  if (value) rows.sort((a, b) => String(value(a)).localeCompare(String(value(b)), 'ko', { numeric: true }) * (sort.isDown ? -1 : 1))
  const holders = guards.filter((g) => g.items.some((i) => checked.includes(i.id))).map((g) => g.name)
  const done = (message: string) => {
    setOpen(null)
    setIsAsking(false)
    onDone(message)
  }
  const add = async (list: Item[]) => {
    await consoleApi.createItems(list.map((i) => ({ ...itemBody(i), guardrail_id: i.guard ?? null })))
    done(`${list.length === 1 ? list[0].name : `${list.length}개`} 추가 완료`)
  }
  return (
    <section className="card">
      <div className={dropped.length > 0 ? 'card-head rail-stick' : 'card-head'}>
        <h2>
          검사 대상 <span className="muted">{items.length}종</span>
        </h2>
        <div className="account-buttons">
          {dropped.length > 0 ? (
            <button className="danger" onClick={() => setIsAsking(true)}>
              <Trash2 size={16} aria-hidden /> {dropped.length}종 삭제
            </button>
          ) : (
            <>
              <button onClick={() => setOpen('file')}>
                <Upload size={16} aria-hidden /> 일괄등록
              </button>
              <button onClick={() => setOpen('add')}>
                <Plus size={16} aria-hidden /> 추가
              </button>
            </>
          )}
        </div>
      </div>
      <div className="rail-scroll" tabIndex={0} role="group" aria-label="검사 대상 목록">
        <table className="usage-table rail-library">
          <thead>
            <tr className="small muted">
              {COLUMNS.map(({ name }, n) => (
                <th key={name} aria-sort={sort.column !== n ? undefined : sort.isDown ? 'descending' : 'ascending'}>
                  {n === 0 && (
                    <input
                      type="checkbox"
                      aria-label="검사 대상 전체 선택"
                      checked={rows.length > 0 && dropped.length === rows.length}
                      onChange={(e) => setChecked(e.target.checked ? rows.map((i) => i.id) : [])}
                    />
                  )}
                  <button className="rail-sort" onClick={() => setSort({ column: n, isDown: sort.column === n ? !sort.isDown : name === WEEK })}>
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
              <th aria-label="고치기" />
            </tr>
          </thead>
          <tbody>
            {rows.map((i) => (
              <tr key={i.id}>
                <th scope="row">
                  <label className="rail-all">
                    <input type="checkbox" checked={checked.includes(i.id)} onChange={(e) => setChecked(toggle(checked, i.id, e.target.checked))} />
                    <span>
                      {i.name} {i.isOff && OFF}
                    </span>
                  </label>
                </th>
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
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {isAsking && (
        <DeleteDialog
          name={nameAll(dropped)}
          onClose={() => setIsAsking(false)}
          onDelete={async (reason) => {
            await consoleApi.deleteItems(
              dropped.map((i) => i.id),
              reason,
            )
            setChecked([])
            done(`${nameAll(dropped)} 삭제 완료`)
          }}
        >
          {dropped.length > 1 && <p>{dropped.map((i) => i.name).join(', ')}</p>}
          {holders.length > 0 && <p>담은 가드레일: {holders.join(', ')}. 여기서도 빠지고 바로 검사 중단</p>}
          {dropped.some((i) => i.built) && <p>기본 제공은 추가의 "기본 대상"에서 다시 넣기 가능</p>}
          {dropped.some((i) => !i.built) && <p>직접 만든 것은 되돌릴 수 없음</p>}
        </DeleteDialog>
      )}
      {open === 'add' && <AddItems items={items} guards={guards} onClose={() => setOpen(null)} onAdd={add} />}
      {open === 'file' && (
        <Dialog title="검사 대상 일괄등록" onClose={() => setOpen(null)}>
          <FileForm items={items} guards={guards} onClose={() => setOpen(null)} onAdd={add} />
        </Dialog>
      )}
      {open && typeof open === 'object' && <EditItem item={open} items={items} guards={guards} onClose={() => setOpen(null)} onDone={done} />}
    </section>
  )
}

const load = async () => {
  const [guards, items, policies, applied, company] = await Promise.all([consoleApi.guardrails(), consoleApi.guardrailItems(), consoleApi.policies(), consoleApi.appliedPolicies(), consoleApi.companyPolicy()])
  // 회사 기준에 항상 검사하는 항목이 있으면 모든 팀이 쓴다
  const uses = (policy: SavedPolicy | undefined, { id, name }: { id: number; name: string }) => isCompanyGuard(company, name) || (policy !== undefined && canAdd(company, name) && hasGuard(policy, id))
  return { uses, policies, applied, guards: guards.map(guardOf), items: items.map(itemOf) }
}
/** 가드레일 탭에서는 항목을 묶고, 검사 항목 탭에서는 항목을 만들고 고친다. 어느 정책에 쓸지는 정책관리에서 정하고, 여기서는 보여주기만 한다 */
export function GuardPage() {
  const loaded = useLoad(load)
  const { guards, items, policies, applied } = loaded.data ?? { guards: [], items: [], policies: [], applied: [] }
  const [isItems, setIsItems] = useState(false)
  const [editing, setEditing] = useState<Item | null>(null) // 가드레일 탭에서 누른 검사 대상
  const [picked, setPicked] = useState(0)
  const [open, setOpen] = useState<'new' | null>(null)
  const [sentence, setSentence] = useState<string | null>(null)
  const [toast, setToast] = useToast()
  const guard = guards.find((g) => g.id === picked) ?? guards[0]
  const done = (message: string) => {
    loaded.retry()
    setToast(message)
  }
  const select = (id: number) => {
    setPicked(id)
    setSentence(null)
    if (matchMedia('(max-width: 1000px)').matches) setTimeout(() => document.getElementById('rail-detail')?.scrollIntoView({ block: 'start' }))
  }
  return (
    <>
      <p className="notice info">저장하면 적용 중인 팀의 질문 검사에 바로 적용. AI 판단은 아직 미실행.</p>
      <div className="tabs action-tabs" role="group" aria-label="화면 고르기">
        <button aria-pressed={!isItems} onClick={() => setIsItems(false)}>
          가드레일
        </button>
        <button aria-pressed={isItems} onClick={() => setIsItems(true)}>
          검사 대상
        </button>
      </div>
      {(!loaded.data || loaded.error) && <Waiting {...loaded} />}
      {loaded.data && isItems && <Items items={items} guards={guards} onDone={done} />}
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
                      <span>
                        <b>{g.name}</b> <span className="muted">검사 대상 {g.items.length}종</span>
                      </span>
                      <span>
                        {applied.filter((a) => loaded.data!.uses(policies.find((p) => p.id === a.guard_policy_id), g)).length}/{applied.length}팀 적용 중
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
              policies={policies.filter((p) => p.is_on && loaded.data!.uses(p, guard))}
              names={guards.filter((g) => g.id !== guard.id).map((g) => g.name)}
              items={items}
              sentence={sentence}
              onSentence={setSentence}
              onItem={(id) => setEditing(items.find((i) => i.id === id) ?? null)}
              onSave={async ({ id, name, version, items: picked }, reason) => {
                await consoleApi.saveGuardrail(id, { name, version, items: memberBody(picked), reason })
                loaded.retry()
                setToast('저장 완료 · 작업 기록에 저장')
              }}
              onDelete={async (reason) => {
                await consoleApi.deleteGuardrail(guard.id, reason)
                loaded.retry()
                setToast(`${guard.name} 삭제 완료`)
              }}
            />
          )}
        </div>
      )}
      {editing && (
        <EditItem
          item={editing}
          items={items}
          guards={guards}
          onClose={() => setEditing(null)}
          onDone={(message) => {
            setEditing(null)
            done(message)
          }}
        />
      )}
      {open === 'new' && (
        <NewGuard
          names={guards.map((g) => g.name)}
          items={items}
          onClose={() => setOpen(null)}
          onSave={async (name, picked) => {
            const { id } = await consoleApi.createGuardrail(name, memberBody(picked))
            loaded.retry()
            select(id)
            setOpen(null)
            setToast(`${name} 생성 완료`)
          }}
        />
      )}
      {toast}
    </>
  )
}
