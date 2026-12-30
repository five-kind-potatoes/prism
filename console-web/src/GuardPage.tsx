import { ChevronRight, Pencil, Plus, TextSearch, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { consoleApi } from './consoleApi'
import { actsFor, AddItems, Dialog, ItemForm, NewGuard, TryDialog } from './GuardDialogs'
import { type Act, ACTS, type Guard, guardOf, HOWS, type Item, itemBody, POLICIES } from './guardExample'
import { GuardRaw } from './GuardRaw'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { pageLink } from './menu'
import { useToast } from './SecurityDialog'

const teamCount = (policies: typeof POLICIES) => policies.reduce((sum, { teams }) => sum + teams.length, 0)
const teamText = (g: Guard) => `${teamCount(POLICIES.filter((p) => g.use[p.id]))}/${teamCount(POLICIES)}팀 적용 중`

/** 가드레일 하나를 고친다. 저장하기 전에는 바뀌지 않고, 저장할 때 사유를 받는다 */
function Detail({
  guard,
  guards,
  onSave,
  onDelete,
}: {
  guard: Guard
  guards: Guard[]
  onSave: (g: Guard, reason: string) => Promise<void>
  onDelete: () => Promise<void>
}) {
  const [draft, setDraft] = useState(guard)
  const [open, setOpen] = useState<'add' | 'try' | Item | null>(null)
  const [shown, setShown] = useState('') // 펼쳐 둔 항목
  const [why, setWhy] = useState('')
  const { isSending, error, setError, send } = useSend()
  const [isNaming, setIsNaming] = useState(false)
  const [isAsking, setIsAsking] = useState(false)
  const using = POLICIES.filter((p) => guard.use[p.id])
  const change = (more: Partial<Guard>) => {
    setError('')
    setDraft({ ...draft, ...more })
  }
  const setItem = (i: Item) => change({ items: draft.items.map((o) => (o.id === i.id ? i : o)) })
  const changes = [
    draft.name !== guard.name && '이름',
    ...draft.items.filter((i) => !guard.items.some((o) => o.id === i.id)).map((i) => `${i.name} 추가`),
    ...guard.items.filter((o) => !draft.items.some((i) => i.id === o.id)).map((o) => `${o.name} 빼기`),
    ...draft.items
      .filter((i) => {
        const o = guard.items.find((x) => x.id === i.id)
        return o && JSON.stringify(o) !== JSON.stringify(i)
      })
      .map((i) => `${i.name} 변경`),
  ].filter(Boolean)
  function save() {
    const n = draft.name.trim()
    if (!n) return setError('이름 입력 필요')
    if (guards.some((g) => g.id !== guard.id && g.name === n)) return setError('같은 이름 있음')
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
      {isAsking &&
        (using.length ? (
          <p className="notice warn rail-ask">
            <span>정책 {using.length}개에서 사용 중. 정책에서 뺀 뒤 지우기 가능</span>
            <button onClick={() => setIsAsking(false)}>확인</button>
          </p>
        ) : (
          <p className="notice danger rail-ask">
            <span>지운 뒤 되돌릴 수 없음</span>
            <button onClick={() => setIsAsking(false)}>취소</button>
            <button className="reject" disabled={isSending} onClick={() => void send(onDelete)}>
              지우기
            </button>
          </p>
        ))}
      <div className="row">
        <h3>
          항목 <span className="muted">{draft.items.length}</span>
        </h3>
        <span className="rail-buttons">
          <button disabled={!draft.items.length} onClick={() => setOpen('try')}>
            <TextSearch size={16} aria-hidden /> 문장 시험
          </button>
          <button onClick={() => setOpen('add')}>
            <Plus size={16} aria-hidden /> 항목 추가
          </button>
        </span>
      </div>
      <ul className="rows rail-items" tabIndex={0} aria-label="항목 목록">
        {draft.items.map((i) => (
          <li key={i.id}>
            <button
              className="rail-name"
              aria-expanded={shown === i.id}
              aria-controls={shown === i.id ? `raw-${i.id}` : undefined}
              title={shown === i.id ? '접기' : '찾는 값 보기'}
              onClick={() => setShown(shown === i.id ? '' : i.id)}
            >
              <ChevronRight size={16} aria-hidden />
              <b>{i.name}</b>
              <span className="small muted one-line">
                {HOWS[i.how][0]} · {i.body}
              </span>
            </button>
            <span className="muted small rail-week">7일 {i.week}건</span>
            <select aria-label={`${i.name} 처리`} value={i.act} onChange={(e) => setItem({ ...i, act: e.target.value as Act })}>
              {actsFor(i.how).map((a) => (
                <option key={a} value={a}>
                  {ACTS[a]}
                </option>
              ))}
            </select>
            <span className="rail-tools">
              <button className="icon" aria-label={`${i.name} 고치기`} title="고치기" onClick={() => setOpen(i)}>
                <Pencil size={15} aria-hidden />
              </button>
              <button className="icon" aria-label={`${i.name} 빼기`} title="빼기" onClick={() => change({ items: draft.items.filter((o) => o.id !== i.id) })}>
                <X size={16} aria-hidden />
              </button>
            </span>
            {shown === i.id && <GuardRaw item={i} onChange={setItem} />}
          </li>
        ))}
        {!draft.items.length && <li className="muted home-empty rail-none">항목 없음</li>}
      </ul>
      <h3 className="rail-second">
        적용 중인 정책 <span className="muted">{using.length}</span>
      </h3>
      {using.length === 0 ? (
        <p className="muted home-empty">적용 중인 정책 없음</p>
      ) : (
        <ul className="rows rail-policies" tabIndex={0} aria-label="적용 중인 정책 목록">
          {using.map((p) => (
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
      )}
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
      {open === 'try' && <TryDialog guard={draft} onClose={() => setOpen(null)} />}
      {open === 'add' && (
        <AddItems
          guard={draft}
          onClose={() => setOpen(null)}
          onAdd={(list) => {
            change({ items: [...draft.items, ...list] })
            setOpen(null)
          }}
        />
      )}
      {open && open !== 'add' && open !== 'try' && (
        <Dialog title={`${open.name} 고치기`} onClose={() => setOpen(null)}>
          <ItemForm
            item={open}
            items={draft.items}
            button="확인"
            onClose={() => setOpen(null)}
            onSave={(i) => {
              setItem(i)
              setOpen(null)
            }}
          />
        </Dialog>
      )}
    </section>
  )
}

/** 가드레일은 이름을 붙인 묶음이다. 왼쪽에서 고르면 오른쪽에서 항목을 고친다. 어느 정책에 쓸지는 정책 화면에서 정하고, 여기서는 보여주기만 한다 */
export function GuardPage() {
  const loaded = useLoad(() => consoleApi.guardrails().then((list) => list.map(guardOf)))
  const guards = loaded.data ?? []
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
      <p className="notice info">가드레일 설정은 DB에 저장. 실제 검사에는 아직 미적용, 적용 중인 정책과 AI 추천은 예시.</p>
      {(!loaded.data || loaded.error) && <Waiting {...loaded} />}
      {loaded.data && (
        <div className="rail-split">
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
                      <span className="row">
                        <b>{g.name}</b>
                        <span className="small muted">7일 {g.items.reduce((n, i) => n + i.week, 0)}건</span>
                      </span>
                      <span className="muted">
                        {g.items.length
                          ? `${g.items
                              .slice(0, 3)
                              .map((i) => i.name)
                              .join(', ')}${g.items.length > 3 ? ` 외 ${g.items.length - 3}` : ''}`
                          : '항목 없음'}
                      </span>
                      <span className="small muted">{teamText(g)}</span>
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
              guards={guards}
              onSave={async ({ id, name, version, items }, reason) => {
                await consoleApi.saveGuardrail(id, { name, version, items: items.map(itemBody), reason })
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
          guards={guards}
          onClose={() => setOpen(null)}
          onSave={async (name, items) => {
            // 준비된 항목은 id가 종류 이름이라 새 항목으로 저장된다
            const { id } = await consoleApi.createGuardrail(name, items.map(itemBody))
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
