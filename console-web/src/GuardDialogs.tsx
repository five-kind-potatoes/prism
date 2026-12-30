import { Download, FileUp, Sparkles, X } from 'lucide-react'
import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { type Act, ACTS, find, type Guard, type How, HOWS, type Item, listOf, POLICIES, READY, run, shapeText, suggest, wrong } from './guardExample'
import { readRosterFile, splitCsv } from './rosterFile'

const LOOK: Record<Act, string> = { block: 'step-100', mask: 'rail-mask', log: 'rail-log' }
const ActLabel = ({ act, past }: { act: Act; past?: boolean }) => (
  <span className={`status ${LOOK[act]}`}>{past ? { block: '막음', mask: '가림', log: '기록' }[act] : ACTS[act]}</span>
)
const HOW_KEYS = Object.keys(HOWS) as How[]
export const actsFor = (how: How) => (['block', 'mask', 'log'] as Act[]).filter((a) => how !== 'ai' || a !== 'mask')

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null),
    id = useId()
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  return (
    <dialog ref={ref} className="rail-dialog" onClose={(e) => e.target === e.currentTarget && onClose()} aria-labelledby={id}>
      <div className="security-title">
        <h2 id={id}>{title}</h2>
        <button type="button" className="icon" aria-label="닫기" onClick={onClose}>
          <X size={18} aria-hidden />
        </button>
      </div>
      {children}
    </dialog>
  )
}

function Marked({ text, hits }: { text: string; hits: { start: number; end: number; act: Act }[] }) {
  const out: ReactNode[] = []
  let at = 0
  hits.forEach((h) => {
    out.push(
      text.slice(at, h.start),
      <mark key={h.start} className={LOOK[h.act]}>
        {text.slice(h.start, h.end)}
      </mark>,
    )
    at = h.end
  })
  return (
    <>
      {out}
      {text.slice(at)}
    </>
  )
}

const SAMPLE = '한빛상사 김OO 고객(CU-204817), 연락처 010-1234-5678, 환불 계좌 110-123-456789로 안내 메일 써 줘'
export function TryDialog({ guards, onClose }: { guards: Guard[]; onClose: () => void }) {
  const [text, setText] = useState(SAMPLE)
  const [policy, setPolicy] = useState('base')
  const r = run(guards, policy, text)
  return (
    <Dialog title="문장 시험" onClose={onClose}>
      <div className="rail-form">
        <label>
          적용할 정책
          <select id="try-policy" value={policy} onChange={(e) => setPolicy(e.target.value)}>
            {POLICIES.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · {p.teams.join(', ')}
              </option>
            ))}
          </select>
        </label>
        <label>
          질문
          <textarea id="try-text" rows={3} maxLength={500} value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        <section className="rail-result" aria-live="polite">
          <div className="row">
            <h3>결과</h3>
            <span className={`status ${r.result === 'pass' ? 'request-approved' : LOOK[r.result as Act]}`}>
              {{ block: '막음', mask: '가린 뒤 전송', pass: '그대로 전송' }[r.result]}
            </span>
          </div>
          <p>
            <Marked text={text} hits={r.hits} />
          </p>
          <ul className="rows rail-hits">
            {r.hits.map((h) => (
              <li key={h.start}>
                <span>
                  <b>{h.item.name}</b>
                  <span className="small muted">{h.guard!.name}</span>
                </span>
                <span className="muted">{text.slice(h.start, h.end)}</span>
                <ActLabel act={h.act} past />
              </li>
            ))}
            {r.ai.map(({ item, guard }) => (
              <li key={item.id}>
                <span>
                  <b>{item.name}</b>
                  <span className="small muted">{guard.name}</span>
                </span>
                <span className="muted">AI 판단</span>
                <span className="muted small">미실행</span>
              </li>
            ))}
          </ul>
          {r.result !== 'pass' && (
            <>
              <h3>{r.result === 'block' ? '직원에게 보일 안내' : 'AI에 보낼 내용'}</h3>
              <blockquote>{r.result === 'block' ? r.hits.find((h) => h.act === 'block')!.item.msg || '질문 내용 확인 필요' : r.sent}</blockquote>
            </>
          )}
        </section>
      </div>
    </Dialog>
  )
}

const EMPTY: Item = { id: '', name: '', built: false, how: 'shape', body: '', act: 'block', skip: '', msg: '', week: 0 }
const BODY: Record<How, [label: string, hint: string]> = {
  shape: ['번호 예시', 'AB-12345'],
  word: ['단어 (쉼표나 줄바꿈으로 구분)', '한빛상사, 인수합병'],
  regex: ['정규식', 'PRJ-[0-9]{4}'],
  ai: ['판단 기준', '채용 합격 여부를 묻는 질문'],
}
export function ItemForm({
  item,
  items,
  button,
  onClose,
  onSave,
}: {
  item?: Item
  items: Item[]
  button: string
  onClose: () => void
  onSave: (i: Item) => void
}) {
  const [g, setG] = useState<Item>(item ?? EMPTY)
  const [sentence, setSentence] = useState('')
  const [error, setError] = useState('')
  const set = (more: Partial<Item>) => {
    setError('')
    setG({ ...g, ...more })
  }
  const [isWriting, setIsWriting] = useState(false)
  const [tip, setTip] = useState<ReturnType<typeof suggest> | null>(null)
  const hits = sentence ? find(g, sentence) : []
  function recommend() {
    setError('')
    setIsWriting(true)
    setTimeout(() => {
      setTip(suggest(g.name))
      setIsWriting(false)
    }, 700)
  }
  return (
    <>
      <form
        className="rail-form"
        onSubmit={(e) => {
          e.preventDefault()
          const bad = wrong(g, items)
          if (bad) return setError(bad)
          onSave({ ...g, name: g.name.trim() })
        }}
      >
        {!item && (
          <fieldset>
            <legend>찾는 방법</legend>
            <div className="issue-choice rail-hows">
              {HOW_KEYS.map((h) => (
                <label key={h}>
                  <input
                    type="radio"
                    name="how"
                    checked={g.how === h}
                    onChange={() => set({ how: h, body: '', act: h === 'ai' && g.act === 'mask' ? 'block' : g.act })}
                  />
                  <span>
                    <b>{HOWS[h][0]}</b>
                    <span className="small muted">{HOWS[h][1]}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {!g.built && (
          <>
            <label>
              항목 이름
              <input
                id="rail-name"
                maxLength={20}
                value={g.name}
                placeholder={g.how === 'ai' ? '채용 결과' : '사번'}
                onChange={(e) => set({ name: e.target.value })}
              />
            </label>
            <div className="rail-field">
              <div className="row">
                <label htmlFor="rail-body">{BODY[g.how][0]}</label>
                {g.how === 'ai' && (
                  <button type="button" disabled={!g.name.trim() || isWriting} onClick={recommend}>
                    <Sparkles size={16} aria-hidden /> {isWriting ? '작성 중' : 'AI 자동추천'}
                  </button>
                )}
              </div>
              <textarea id="rail-body" rows={2} maxLength={2000} value={g.body} placeholder={BODY[g.how][1]} onChange={(e) => set({ body: e.target.value })} />
              {g.how === 'shape' && g.body.trim() && <span className="small muted">{listOf(g.body).map(shapeText).join(' / ')}</span>}
            </div>
          </>
        )}
        <label>
          제외할 값
          <input
            id="rail-skip"
            maxLength={500}
            value={g.skip}
            placeholder={g.how === 'ai' ? '채용 공고 작성, 면접 질문 만들기' : '쉼표로 구분'}
            onChange={(e) => set({ skip: e.target.value })}
          />
        </label>
        <div className="rail-two">
          <label>
            처리
            <select id="rail-act" value={g.act} onChange={(e) => set({ act: e.target.value as Act })}>
              {actsFor(g.how).map((a) => (
                <option key={a} value={a}>
                  {ACTS[a]}
                </option>
              ))}
            </select>
          </label>
          <label>
            막을 때 직원 안내
            <input
              id="rail-msg"
              maxLength={100}
              value={g.msg}
              placeholder={g.how === 'ai' ? '채용 결과는 인사팀에 문의' : '사번 삭제 후 다시 질문'}
              onChange={(e) => set({ msg: e.target.value })}
            />
          </label>
        </div>
        {g.how !== 'ai' && (
          <label>
            시험 문장
            <input id="rail-try" maxLength={300} value={sentence} placeholder="제 사번은 AB-12345예요" onChange={(e) => setSentence(e.target.value)} />
            {sentence && (
              <span className="rail-live" role="status">
                {hits.length ? (
                  <>
                    <b>{hits.length}건 찾음</b> <Marked text={sentence} hits={hits} />
                  </>
                ) : (
                  '찾은 값 없음'
                )}
              </span>
            )}
          </label>
        )}
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="security-actions">
          <button type="button" onClick={onClose}>
            취소
          </button>
          <button className="primary">{button}</button>
        </div>
      </form>
      {tip && (
        <Dialog title="AI 추천 적용" onClose={() => setTip(null)}>
          <dl className="rail-facts rail-tip">
            <div>
              <dt>항목 이름</dt>
              <dd>{g.name}</dd>
            </div>
            <div>
              <dt>판단 기준</dt>
              <dd>{tip.body}</dd>
            </div>
            <div>
              <dt>제외할 값</dt>
              <dd>{tip.skip}</dd>
            </div>
            <div>
              <dt>직원 안내</dt>
              <dd>{tip.msg}</dd>
            </div>
          </dl>
          <div className="security-actions">
            <button type="button" onClick={() => setTip(null)}>
              취소
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => {
                set(tip)
                setTip(null)
              }}
            >
              적용
            </button>
          </div>
        </Dialog>
      )}
    </>
  )
}

/** 처음부터 있는 항목 고르기. 이미 담은 것은 보이지 않는다 */
function ReadyList({ items, picked, onPick }: { items: Item[]; picked: string[]; onPick: (ids: string[]) => void }) {
  const rest = READY.filter((r) => !items.some((i) => i.id === r.id))
  if (!rest.length) return <p className="muted home-empty">모두 추가됨</p>
  return (
    <ul className="issue-aliases rail-ready">
      {rest.map((r) => (
        <li key={r.id}>
          <label>
            <input
              type="checkbox"
              checked={picked.includes(r.id)}
              onChange={(e) => onPick(e.target.checked ? [...picked, r.id] : picked.filter((id) => id !== r.id))}
            />
            <span>
              {r.name} <span className="small muted">{r.body}</span>
            </span>
            <ActLabel act={r.act} />
          </label>
        </li>
      ))}
    </ul>
  )
}

const HEAD = ['이름', '찾는 방법', '찾을 내용', '처리', '제외할 값', '직원 안내']
const EXAMPLES = `(예시) 사번,번호 모양,AB-12345,막기,,사번 삭제 후 다시 질문
(예시) 거래처,단어 목록,한빛상사;새봄물산,가리기,,
(예시) 공사번호,정규식,PRJ-[0-9]{4},기록만,PRJ-0000,
(예시) 채용 결과,AI 판단,지원자의 합격 여부를 묻는 질문,막기,채용 공고 작성,채용 결과는 인사팀에 문의`
/** 이름이 (예시)로 시작하는 줄은 올려도 넣지 않는다. 맨 앞의 BOM이 있어야 엑셀에서 한글이 깨지지 않는다 */
const ITEM_FORM = `data:text/csv;charset=utf-8,${encodeURIComponent(`\uFEFF${HEAD.join()}\r\n${EXAMPLES.replace(/\n/g, '\r\n')}\r\n`)}`

type FileRow = { g: Item; bad: string }
function readItems(text: string, items: Item[]): FileRow[] {
  const [head, ...rows] = splitCsv(text)
  if (HEAD.some((name, i) => head?.[i] !== name)) throw new Error('서식과 다른 파일')
  const seen = [...items]
  const list = rows
    .filter(([name]) => !name.startsWith('(예시)'))
    .map((row, i) => {
      const [name = '', how = '', body = '', act = '', skip = '', msg = ''] = row
      const h = HOW_KEYS.find((key) => HOWS[key][0] === how)
      const a = (['block', 'mask', 'log'] as Act[]).find((key) => ACTS[key] === act)
      const isList = h === 'word' || h === 'shape'
      const g: Item = {
        ...EMPTY,
        id: `f${Date.now()}${i}`,
        name,
        how: h ?? 'shape',
        body: isList ? body.replace(/;/g, ', ') : body,
        act: a ?? 'block',
        skip: skip.replace(/;/g, ', '),
        msg,
      }
      const bad = !h
        ? `찾는 방법 오류: ${how || '빈칸'}`
        : !a
          ? `처리 오류: ${act || '빈칸'}`
          : h === 'ai' && a === 'mask'
            ? 'AI 판단은 가리기 불가'
            : wrong(g, seen)
      if (!bad) seen.push(g)
      return { g, bad }
    })
  if (!list.length) throw new Error('작성된 항목 없음')
  return list
}

/** 서식을 채운 파일로 여러 항목을 한 번에 넣는다. 틀린 줄은 이유를 보여주고 뺀다 */
function FileForm({ items, onClose, onAdd }: { items: Item[]; onClose: () => void; onAdd: (list: Item[]) => void }) {
  const [fileName, setFileName] = useState('')
  const [rows, setRows] = useState<FileRow[]>([])
  const [error, setError] = useState('')
  const [isOver, setIsOver] = useState(false)
  const good = rows.filter((r) => !r.bad)
  async function read(file?: File) {
    if (!file) return
    setFileName(file.name)
    setRows([])
    setError('')
    if (file.size > 1_000_000) return setError('1MB 초과')
    try {
      setRows(readItems(await readRosterFile(file), items))
    } catch (reason) {
      setError((reason as Error).message)
    }
  }
  return (
    <div
      className="rail-form"
      onDragOver={(e) => {
        e.preventDefault()
        setIsOver(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setIsOver(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setIsOver(false)
        void read(e.dataTransfer.files[0])
      }}
    >
      <a className="rail-link" href={ITEM_FORM} download="가드레일_항목_서식.csv">
        <Download size={16} aria-hidden /> CSV 서식 다운로드
      </a>
      <label className={isOver ? 'rail-drop dragging' : 'rail-drop'}>
        <FileUp size={24} aria-hidden />
        <b>{fileName || '파일을 끌어다 놓거나 눌러서 선택'}</b>
        <span className="small muted">{fileName ? '다른 파일로 바꾸기' : 'CSV, 1MB까지'}</span>
        <input
          id="rail-file"
          type="file"
          accept=".csv"
          aria-label="CSV 파일 선택"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            void read(file)
          }}
        />
      </label>
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {rows.length > 0 && (
        <ul className="rows rail-hits rail-ready">
          {rows.map(({ g, bad }, i) => (
            <li key={i}>
              <b>{g.name || '이름 없음'}</b>
              <span className="muted">
                {HOWS[g.how][0]} · {g.body}
              </span>
              {bad ? <span className="over small">{bad}</span> : <ActLabel act={g.act} />}
            </li>
          ))}
        </ul>
      )}
      <div className="security-actions">
        {rows.length > good.length && <span className="first muted rail-skipn">오류 {rows.length - good.length}개 제외</span>}
        <button type="button" onClick={onClose}>
          취소
        </button>
        <button type="button" className="primary" disabled={!good.length} onClick={() => onAdd(good.map(({ g }) => g))}>
          {good.length ? `${good.length}개 추가` : '추가'}
        </button>
      </div>
    </div>
  )
}

export function AddItems({ guard, onClose, onAdd }: { guard: Guard; onClose: () => void; onAdd: (list: Item[]) => void }) {
  const [tab, setTab] = useState<'ready' | 'own' | 'file'>('ready')
  const [picked, setPicked] = useState<string[]>([])
  return (
    <Dialog title={`${guard.name || '새 가드레일'}에 항목 추가`} onClose={onClose}>
      <div className="tabs rail-tabs">
        {(
          [
            ['ready', '준비된 항목'],
            ['own', '직접 만들기'],
            ['file', '파일'],
          ] as const
        ).map(([t, name]) => (
          <button key={t} type="button" aria-pressed={tab === t} onClick={() => setTab(t)}>
            {name}
          </button>
        ))}
      </div>
      {tab === 'ready' && (
        <div className="rail-form">
          <ReadyList items={guard.items} picked={picked} onPick={setPicked} />
          <div className="security-actions">
            <button type="button" onClick={onClose}>
              취소
            </button>
            <button type="button" className="primary" disabled={!picked.length} onClick={() => onAdd(READY.filter((r) => picked.includes(r.id)))}>
              {picked.length ? `${picked.length}개 추가` : '추가'}
            </button>
          </div>
        </div>
      )}
      {tab === 'own' && <ItemForm items={guard.items} button="추가" onClose={onClose} onSave={(i) => onAdd([{ ...i, id: `n${Date.now()}` }])} />}
      {tab === 'file' && <FileForm items={guard.items} onClose={onClose} onAdd={onAdd} />}
    </Dialog>
  )
}

export function NewGuard({ guards, onClose, onSave }: { guards: Guard[]; onClose: () => void; onSave: (g: Guard) => void }) {
  const [name, setName] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const [error, setError] = useState('')
  return (
    <Dialog title="새 가드레일" onClose={onClose}>
      <form
        className="rail-form"
        onSubmit={(e) => {
          e.preventDefault()
          const n = name.trim()
          if (!n) return setError('이름 입력 필요')
          if (guards.some((g) => g.name === n)) return setError('같은 이름 있음')
          onSave({ id: `g${Date.now()}`, name: n, items: READY.filter((r) => picked.includes(r.id)), use: {} })
        }}
      >
        <label>
          이름
          <input
            id="rail-guard-name"
            maxLength={20}
            value={name}
            placeholder="인사 정보"
            onChange={(e) => {
              setError('')
              setName(e.target.value)
            }}
          />
        </label>
        <fieldset>
          <legend>준비된 항목</legend>
          <ReadyList items={[]} picked={picked} onPick={setPicked} />
        </fieldset>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="security-actions">
          <button type="button" onClick={onClose}>
            취소
          </button>
          <button className="primary">만들기</button>
        </div>
      </form>
    </Dialog>
  )
}
