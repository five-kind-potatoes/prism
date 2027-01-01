import { Download, FileUp, Search, Send, Sparkles, X } from 'lucide-react'
import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { consoleApi, type TrialResult } from './consoleApi'
import {
  type Act,
  ACTS,
  addTo,
  CATEGORIES,
  firstAct,
  type How,
  HOWS,
  type Item,
  itemBody,
  listOf,
  lostItems,
  type Member,
  PROMPT,
  shapeText,
  valueOf,
  wrong,
} from './guardExample'
import { useSend } from './KeyPage'
import itemForm from './guardItems.xlsx?url'
import { readRosterFile, splitCsv } from './rosterFile'
import { fillXlsx, readXlsx } from './xlsxFile'

const LOOK: Record<Act, string> = { block: 'step-100', mask: 'rail-mask', log: 'rail-log' }
const ActLabel = ({ act, past }: { act: Act; past?: boolean }) => (
  <span className={`status ${LOOK[act]}`}>{past ? { block: '막음', mask: '가림', log: '기록' }[act] : ACTS[act]}</span>
)
const HOW_KEYS = Object.keys(HOWS) as How[]
export const OFF = <span className="tag rail-off">사용 안 함</span>
/** 기밀 질문은 틀릴 때가 있어 기록만 한다. 서버도 다른 처리를 받지 않는다 */
export const actsFor = ({ how, built }: Item) => (['block', 'mask', 'log'] as Act[]).filter((a) => (built === 'confidential' ? a === 'log' : how !== 'ai' || a !== 'mask'))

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

const Marked = ({ parts, items }: { parts: TrialResult['parts']; items: Member[] }) =>
  parts.map(({ text, item }, i) =>
    item === null ? (
      text
    ) : (
      <mark key={i} className={LOOK[items[item].act]}>
        {text}
      </mark>
    ),
  )

type Trial = { items: Member[]; result: TrialResult }
/** 문장을 게이트웨이의 실제 검사로 시험한다. 쓰는 동안에는 기다렸다가 멈추면 보낸다 */
function useTrial(items: Member[], text: string) {
  const [trial, setTrial] = useState<Trial | null>(null)
  const [error, setError] = useState('')
  const body = items.map((item) => ({ ...itemBody(item), action: item.act }))
  const key = JSON.stringify([text, body])
  useEffect(() => {
    let isOld = false
    setError('')
    if (!text.trim()) return setTrial(null)
    const timer = setTimeout(() => {
      consoleApi.tryGuardrail(text, body).then(
        (result) => !isOld && setTrial({ items, result }),
        (reason: Error) => {
          if (isOld) return
          setTrial(null)
          setError(reason.message)
        },
      )
    }, 300)
    return () => {
      isOld = true
      clearTimeout(timer)
    }
    // items는 그릴 때마다 새로 만들어져서 내용(key)으로 비교한다
  }, [key])
  return { trial, error }
}

/**
 * 고른 가드레일 하나만 시험한다. 저장하지 않은 내용도 그대로 시험한다. 여러 가드레일을 함께 보는 시험은 정책 화면의 몫이다.
 * AI가 판단하게 되면 시험할 때마다 비용이 들어서, 쓰는 동안 보내지 않고 전송을 눌러야 검사한다.
 */
export function TryCard({ name, items, text, onText }: { name: string; items: Member[]; text: string; onText: (text: string) => void }) {
  const { isSending, error, setError, send } = useSend()
  const [trial, setTrial] = useState<(Trial & { key: string }) | null>(null)
  const body = items.map((item) => ({ ...itemBody(item), action: item.act }))
  const key = JSON.stringify([text, body])
  return (
    <section className="card rail-try" aria-label="문장 시험">
      <div className="card-head">
        <h2>
          문장 시험 <span className="muted">{name || '이름 없음'}</span>
        </h2>
      </div>
      <form
        className="rail-form"
        onSubmit={(e) => {
          e.preventDefault()
          void send(async () => setTrial({ key, items, result: await consoleApi.tryGuardrail(text, body) }))
        }}
      >
        <textarea
          id="try-text"
          aria-label="시험할 문장"
          rows={3}
          maxLength={2000}
          value={text}
          disabled={!items.length}
          placeholder={items.length ? '시험할 문장 입력' : '검사 대상 없음'}
          onChange={(e) => {
            setError('')
            onText(e.target.value)
          }}
        />
        <button className="primary" disabled={isSending || !items.length || !text.trim()}>
          <Send size={16} aria-hidden /> {isSending ? '검사 중' : '전송'}
        </button>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        {/* 보낸 뒤에 문장이나 처리를 바꾸면 맞지 않는 결과라서 지운다 */}
        {trial?.key === key && (
          <div className="rail-live-result" role="region" aria-label="시험 결과" aria-live="polite" tabIndex={0}>
            <section className="rail-result">
              <TrialView {...trial} />
            </section>
          </div>
        )}
      </form>
    </section>
  )
}

function TrialView({ items, result: { result, parts, message, confidential } }: Trial) {
  // 게이트웨이의 기록과 똑같이 같은 값은 한 건으로 센다
  const masked: Record<string, Set<string>> = {}
  for (const { text, item } of parts) if (item !== null && items[item].act === 'mask') (masked[items[item].name] ??= new Set()).add(text)
  return (
    <>
      <div className="account-buttons">
        <h3>결과</h3>
        <span className={`status ${result === 'pass' ? 'request-approved' : LOOK[result]}`}>
          {{ block: '막음', mask: '가린 뒤 전송', pass: '그대로 전송' }[result]}
        </span>
      </div>
      <ul className="rows rail-hits">
        {parts.map(
          ({ text, item }, i) =>
            item !== null && (
              <li key={i}>
                <b>{items[item].name}</b>
                <span className="muted">{text}</span>
                <ActLabel act={items[item].act} past />
              </li>
            ),
        )}
        {confidential !== null && (
          <li>
            <b>기밀 질문</b>
            <span className="muted">{Math.round(confidential * 100)}점</span>
            {confidential > 0.7 ? <ActLabel act="log" past /> : <span className="muted small">70점 이하</span>}
          </li>
        )}
        {items
          .filter(({ how }) => how === 'ai')
          .map((item) => (
            <li key={item.id}>
              <b>{item.name}</b>
              <span className="muted">AI 판단</span>
              <span className="muted small">미실행</span>
            </li>
          ))}
      </ul>
      {result === 'block' ? (
        <>
          <h3>직원에게 보일 안내</h3>
          <blockquote>
            {/* client-app/src/lib/gateway.ts의 personal_info_blocked 제목과 똑같이 둔다 */}
            <b>전송 차단</b>
            {`\n${message}`}
          </blockquote>
        </>
      ) : (
        <>
          {/* 챗봇에는 뜨지 않는 내용이라 제목을 직원 안내와 다르게 둔다 */}
          <h3>LLM 전송</h3>
          <blockquote>
            {result === 'mask'
              ? `${Object.entries(masked)
                  .map(([name, values]) => `${name} ${values.size}건`)
                  .join(', ')} 가린 뒤 LLM에 전송`
              : '가린 값 없이 그대로 LLM에 전송'}
          </blockquote>
        </>
      )}
    </>
  )
}

/** 지우기 전에 한 번 더 묻고 사유를 받는다 */
export function DeleteDialog({
  name,
  verb = '삭제',
  children,
  onClose,
  onDelete,
}: {
  name: string
  verb?: string
  children: ReactNode
  onClose: () => void
  onDelete: (reason: string) => Promise<void>
}) {
  const [why, setWhy] = useState('')
  const { isSending, error, setError, send } = useSend()
  return (
    <Dialog title={`${name} ${verb}`} onClose={onClose}>
      <form
        className="rail-form"
        onSubmit={(e) => {
          e.preventDefault()
          if (!why.trim()) return setError('사유 입력 필요')
          void send(() => onDelete(why.trim()))
        }}
      >
        <div className="rail-warn">{children}</div>
        <label>
          사유
          <input
            id="rail-delete-why"
            maxLength={100}
            value={why}
            onChange={(e) => {
              setError('')
              setWhy(e.target.value)
            }}
          />
        </label>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="security-actions">
          <button type="button" onClick={onClose}>
            취소
          </button>
          <button className="reject" disabled={isSending}>
            {verb}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

const EMPTY: Item = { id: 0, version: 0, name: '', category: '회사 정보', how: 'shape', body: '', more: '', skip: '', prompt: PROMPT, week: 0 }
const BODY: Record<How, [label: string, hint: string]> = {
  shape: ['번호 예시', 'AB-12345'],
  word: ['단어 (쉼표나 줄바꿈으로 구분)', ''],
  regex: ['정규식', 'PRJ-[0-9]{4}'],
  ai: ['판단 기준', '채용 합격 여부를 묻는 질문'],
}
/** 창이 작아도 시험 결과가 보이게 한다 */
const show = (found: HTMLElement | null) => found?.scrollIntoView({ block: 'nearest' })
/** AI에 추천받는 칸 */
type Part = Parameters<typeof consoleApi.suggestItem>[2]
export type GuardName = { id: number; name: string }
/** 검사 항목을 만들거나 고친다. guards는 새로 만들 때 담을 곳이다. item이 있으면 고치는 것이고, 담은 가드레일 모두에 적용되므로 사유를 받는다 */
export function ItemForm({
  item,
  items,
  guards = [],
  users = [],
  onClose,
  onSave,
}: {
  item?: Item
  items: Item[]
  guards?: GuardName[]
  users?: string[]
  onClose: () => void
  onSave: (i: Item, why: string) => Promise<void>
}) {
  const [g, setG] = useState<Item>(item ?? EMPTY)
  const [why, setWhy] = useState('')
  const [sentence, setSentence] = useState('')
  const { isSending, error, setError, send } = useSend()
  const set = (more: Partial<Item>) => {
    setError('')
    setG({ ...g, ...more })
  }
  const [writing, setWriting] = useState<Part | null>(null)
  const [tip, setTip] = useState<{ body: string; skip: string } | null>(null)
  // AI가 마지막으로 넣은 시험 문장. 직접 쓴 문장은 지우지 않으려고 기억한다
  const [written, setWritten] = useState('')
  // 이름과 찾을 내용을 채우기 전에는 시험할 수 없다
  const bad = wrong(g, items)
  const { trial, error: trialError } = useTrial([{ ...g, act: 'block' }], bad || g.how === 'ai' ? '' : sentence)
  const hits = trial?.result.parts.filter(({ item }) => item !== null).length ?? 0
  async function recommend(part: Part) {
    if (!g.name.trim()) {
      setError('대상 이름 입력 필요')
      return document.getElementById('rail-name')?.focus()
    }
    const value = valueOf(g)
    const needsValue = part === 'sentence' || (part === 'skip' && g.how !== 'ai')
    if (needsValue && bad) return setError(bad)
    if (needsValue && !value) return setError('예시를 만들 수 없는 정규식. 직접 입력 필요')
    setError('')
    setWriting(part)
    await consoleApi.suggestItem(g.name.trim(), g.how, part).then(
      ({ find, skip, sentences }) => {
        const fill = (texts: string[]) => texts.map((text) => text.replaceAll('{값}', value))
        if (part === 'find') setTip({ body: find.join(', '), skip: skip.join(', ') })
        // 기다리는 동안 다른 칸을 고쳤을 수 있어 지금 값에 더한다
        if (part === 'more') setG((now) => ({ ...now, more: addTo(now.more, find) }))
        if (part === 'skip') setG((now) => ({ ...now, skip: addTo(now.skip, fill(skip)) }))
        if (part === 'sentence') {
          const next = fill(sentences).join('\n')
          setSentence((now) => (!now.trim() || now === written ? next : `${now}\n${next}`))
          setWritten(next)
        }
      },
      (reason: Error) => setError(reason.message),
    )
    setWriting(null)
  }
  /** 칸 안 오른쪽에 AI 추천 아이콘을 둔다 */
  const withAi = (part: Part, label: string, field: ReactNode) => {
    const name = writing === part ? 'AI 추천 작성 중' : 'AI 자동추천'
    return (
      <div className="rail-ai">
        {field}
        <button type="button" className="icon" disabled={writing !== null} aria-busy={writing === part} aria-label={`${label} ${name}`} title={name} onClick={() => void recommend(part)}>
          <Sparkles size={18} aria-hidden />
        </button>
      </div>
    )
  }
  return (
    <>
      <form
        className="rail-form"
        onSubmit={(e) => {
          e.preventDefault()
          if (bad) return setError(bad)
          if (!item && !g.guard) return setError(guards.length ? '가드레일 선택 필요' : '가드레일을 먼저 만들어야 함')
          if (item && JSON.stringify(itemBody(g)) === JSON.stringify(itemBody(item))) return setError('바뀐 내용 없음')
          if (item && !why.trim()) return setError('사유 입력 필요')
          void send(() => onSave({ ...g, name: g.name.trim() }, why.trim()))
        }}
      >
        <div className={item ? 'rail-form' : 'rail-form rail-fields'}>
          {item && <p className="muted small rail-users">{users.length ? `${users.join(', ')}에 바로 적용` : '담은 가드레일 없음'}</p>}
          {g.built && (
            <>
              <div className="rail-field">
                <span>
                  찾는 규칙 <span className="small muted">기본 제공, 변경 불가</span>
                </span>
                <p className="rail-live">
                  <b>{g.body}</b> {g.rule}
                </p>
              </div>
              {/* 이름, 주소, 기밀 질문은 번호가 아니라 예시를 더할 수 없다 */}
              {g.built !== 'name' && g.built !== 'address' && g.built !== 'confidential' && (
              <div className="rail-field">
                <label htmlFor="rail-more">추가할 번호 예시</label>
                {withAi(
                  'more',
                  '추가할 번호 예시',
                  <input id="rail-more" maxLength={500} value={g.more} placeholder="1588-1234 (쉼표로 구분)" onChange={(e) => set({ more: e.target.value })} />,
                )}
                {g.more.trim() && <span className="small muted">{listOf(g.more).map(shapeText).join(' / ')}</span>}
              </div>
              )}
            </>
          )}
          {!g.built && (
            <>
              <label>
                대상 이름
                <input
                  id="rail-name"
                  maxLength={20}
                  value={g.name}
                  autoComplete="off"
                  onChange={(e) => set({ name: e.target.value })}
                />
              </label>
              <fieldset className="rail-field">
                <legend>찾는 규칙 {item && <span className="small muted">{HOWS[g.how][0]}</span>}</legend>
                {!item && (
                  <div className="issue-choice rail-hows">
                    {HOW_KEYS.map((h) => (
                      <label key={h}>
                        <input type="radio" name="how" checked={g.how === h} onChange={() => set({ how: h, body: '' })} />
                        <span>
                          <b>{HOWS[h][0]}</b>
                          <span className="small muted">{HOWS[h][1]}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                )}
                <label className="small muted" htmlFor="rail-body">
                  {BODY[g.how][0]}
                </label>
                {withAi(
                  'find',
                  '찾는 규칙',
                  <textarea
                    id="rail-body"
                    rows={2}
                    maxLength={2000}
                    value={g.body}
                    placeholder={BODY[g.how][1]}
                    onChange={(e) => set({ body: e.target.value })}
                  />,
                )}
                {g.how === 'shape' && g.body.trim() && <span className="small muted">{listOf(g.body).map(shapeText).join(' / ')}</span>}
              </fieldset>
            </>
          )}
          <label>
            카테고리
            <select id="rail-category" value={g.category} onChange={(e) => set({ category: e.target.value as Item['category'] })}>
              {CATEGORIES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          {!item && (
            <label>
              가드레일
              <select id="rail-guard" value={g.guard ?? ''} onChange={(e) => set({ guard: Number(e.target.value) || undefined })}>
                <option value="">선택</option>
                {guards.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {g.built !== 'confidential' && (
            <div className="rail-field">
              <label htmlFor="rail-skip">제외할 값</label>
              {withAi(
                'skip',
                '제외할 값',
                <input
                  id="rail-skip"
                  maxLength={500}
                  value={g.skip}
                  placeholder={g.how === 'ai' ? '채용 공고 작성, 면접 질문 만들기' : '쉼표로 구분'}
                  onChange={(e) => set({ skip: e.target.value })}
                />,
              )}
            </div>
          )}
          {g.how === 'ai' && (
            <div className="rail-field">
              <div className="row">
                <label htmlFor="rail-prompt">시스템 프롬프트</label>
                {g.prompt !== PROMPT && (
                  <button type="button" onClick={() => set({ prompt: PROMPT })}>
                    기본값으로
                  </button>
                )}
              </div>
              <textarea id="rail-prompt" rows={9} maxLength={4000} value={g.prompt} onChange={(e) => set({ prompt: e.target.value })} />
              <span className="small muted">{'{판단 기준}, {제외할 값} 자리에 위에 적은 내용이 들어감'}</span>
            </div>
          )}
          {g.how !== 'ai' && g.built !== 'confidential' && (
            <div className="rail-field">
              <label htmlFor="rail-try">시험 문장</label>
              {withAi(
                'sentence',
                '시험 문장',
                <textarea id="rail-try" rows={2} maxLength={1000} value={sentence} placeholder="제 사번은 AB-12345예요" onChange={(e) => setSentence(e.target.value)} />,
              )}
              {sentence && (
                <span className="rail-live" role="status" ref={show}>
                  {bad || trialError || !trial ? (
                    bad || trialError || '검사 중'
                  ) : hits ? (
                    <>
                      <b>{hits}건 찾음</b> <Marked parts={trial.result.parts} items={trial.items} />
                    </>
                  ) : (
                    '찾은 값 없음'
                  )}
                </span>
              )}
            </div>
          )}
          {item && (
            <label>
              사유
              <input
                id="rail-item-why"
                maxLength={100}
                value={why}
                onChange={(e) => {
                  setError('')
                  setWhy(e.target.value)
                }}
              />
            </label>
          )}
        </div>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="security-actions">
          <button type="button" onClick={onClose}>
            취소
          </button>
          <button className="primary" disabled={isSending}>
            {item ? '저장' : '추가'}
          </button>
        </div>
      </form>
      {tip && (
        <Dialog title="AI 추천 적용" onClose={() => setTip(null)}>
          <dl className="rail-facts rail-tip">
            <div>
              <dt>대상 이름</dt>
              <dd>{g.name}</dd>
            </div>
            <div>
              <dt>{BODY[g.how][0].split(' (')[0]}</dt>
              <dd>{tip.body}</dd>
            </div>
            <div>
              <dt>제외할 값</dt>
              <dd>{tip.skip || '없음'}</dd>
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
                // 단어와 번호는 적어 둔 것에 더하고, 하나만 쓰는 정규식과 판단 기준은 바꾼다
                const isList = g.how === 'word' || g.how === 'shape'
                set({ body: isList ? addTo(g.body, listOf(tip.body)) : tip.body, skip: addTo(g.skip, listOf(tip.skip)) })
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

/** 검사 항목에서 체크해서 담는다. 가나다순이고, 찾느라 안 보이는 항목의 체크도 그대로 남는다 */
function PickList({ items, picked, onPick }: { items: Item[]; picked: number[]; onPick: (ids: number[]) => void }) {
  const [word, setWord] = useState('')
  const plain = (text: string) => text.replace(/\s/g, '').toLowerCase()
  const shown = items
    .filter((i) => plain(`${i.name}\n${i.body}\n${i.category}`).includes(plain(word)))
    .sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }))
  return (
    <div className="rail-pick">
      <div className="rail-find">
        <Search size={18} aria-hidden="true" />
        <input
          type="search"
          autoComplete="off"
          aria-label="검사 대상 검색"
          placeholder="검사 대상 검색"
          value={word}
          onChange={(e) => setWord(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
        />
      </div>
      <ul className="issue-aliases rail-ready">
        {shown.map((i) => (
          <li key={i.id}>
            <label>
              <input
                type="checkbox"
                checked={picked.includes(i.id)}
                disabled={i.isOff && !picked.includes(i.id)}
                onChange={(e) => onPick(e.target.checked ? [...picked, i.id] : picked.filter((id) => id !== i.id))}
              />
              <span>
                {i.name} {i.isOff && OFF} <span className="small muted">{i.body}</span>
              </span>
            </label>
          </li>
        ))}
        {!shown.length && <li className="muted">검색 결과 없음</li>}
      </ul>
    </div>
  )
}

export type Picked = { id: number; act: Act }
/** 이미 담은 항목은 정해 둔 처리와 순서를 그대로 두고, 새로 담은 것은 뒤에 붙인다 */
const pickedOf = (items: Item[], ids: number[], old: Picked[]): Picked[] => [
  ...old.filter(({ id }) => ids.includes(id)),
  ...items.filter(({ id }) => ids.includes(id) && !old.some((o) => o.id === id)).map((i) => ({ id: i.id, act: firstAct(i) })),
]

/** 서식(guardItems.xlsx)은 찾는 규칙마다 시트가 하나씩이고, 시트 이름이 찾는 규칙이다. 여기 적은 것은 찾을 내용을 적는 칸의 이름이다 */
const SHEET_BODY: Record<How, string> = { shape: '번호 예시', word: '단어', ai: '판단 기준', regex: '정규식' }
/** 시트가 없는 CSV와 JSON은 찾는 규칙도 칸으로 받는다 */
const CSV_HEAD = ['대상 이름', '찾는 규칙', '찾을 내용', '카테고리', '가드레일']
/** 서버가 한 번에 받는 개수. 서식의 시트마다 이만큼 줄이 있다 */
const MAX_ROWS = 100

function saveFile(file: Blob, name: string) {
  const url = URL.createObjectURL(file)
  Object.assign(document.createElement('a'), { href: url, download: name }).click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
/** 받을 때마다 지금의 카테고리와 가드레일로 드롭다운을 채운다 */
const saveForm = async (guards: GuardName[]) =>
  saveFile(await fillXlsx(itemForm, { '@CATEGORY': CATEGORIES, '@GUARD': guards.map(({ name }) => name) }), '검사_대상_서식.xlsx')
/** 찾는 규칙마다 예시가 하나씩 있다. 엑셀 서식처럼 이름이 (예시)로 시작하는 것은 등록하지 않는다 */
function saveJsonForm(guards: GuardName[]) {
  const rows = [
    { '대상 이름': '(예시) 고객번호', '찾는 규칙': HOWS.shape[0], '찾을 내용': ['CU-123456'], 카테고리: '회사 정보', '제외할 값': ['CU-000000'] },
    { '대상 이름': '(예시) 금지어', '찾는 규칙': HOWS.word[0], '찾을 내용': ['한빛상사', '인수합병'], 카테고리: '회사 정보' },
    { '대상 이름': '(예시) 출시 전 제품', '찾는 규칙': HOWS.ai[0], '찾을 내용': '출시 전 제품이나 프로젝트를 묻는 질문', 카테고리: '회사 정보' },
    { '대상 이름': '(예시) 계약번호', '찾는 규칙': HOWS.regex[0], '찾을 내용': 'CT[0-9]{4}-[0-9]{4}', 카테고리: '회사 정보' },
  ].map((row) => ({ ...row, 가드레일: guards[0]?.name ?? '' }))
  saveFile(new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' }), '검사_대상_서식.json')
}

/** JSON 목록을 CSV처럼 첫 줄이 칸 이름인 표로 바꾼다. 여러 값은 배열로도 적을 수 있다 */
function splitJson(text: string): string[][] {
  let list: unknown
  try {
    list = JSON.parse(text)
  } catch {
    throw new Error('JSON 문법 오류')
  }
  if (!Array.isArray(list) || !list.every((row) => row && typeof row === 'object')) throw new Error('서식과 다른 파일')
  const head = [...new Set(list.flatMap((row) => Object.keys(row)))]
  return [head, ...list.map((row) => head.map((title) => [row[title] ?? ''].flat().join(';').trim()))]
}

type FileRow = { g: Item; bad: string }
const howOf = (name: string) => HOW_KEYS.find((key) => HOWS[key][0] === name)
/** 엑셀 파일은 ZIP이라 PK로 시작한다. 엑셀이 없으면 CSV와 JSON도 받는다 */
async function readItems(file: File, items: Item[], guards: GuardName[]): Promise<FileRow[]> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const isXlsx = bytes[0] === 0x50 && bytes[1] === 0x4b
  const split = /\.json$/i.test(file.name) ? splitJson : splitCsv
  const sheets = isXlsx ? await readXlsx(bytes) : [{ name: '', rows: split(await readRosterFile(file)) }]
  const good = sheets.filter(({ name, rows: [head = []] }) => {
    const h = howOf(name)
    return (h ? ['대상 이름', SHEET_BODY[h], '카테고리', '가드레일'] : isXlsx ? [name] : CSV_HEAD).every((title) => head.includes(title))
  })
  if (!good.length) throw new Error('서식과 다른 파일')
  const lines = good.flatMap(({ name, rows: [head, ...rows] }) =>
    rows.map((row) => {
      const cell = (title: string) => row[head.indexOf(title)] ?? ''
      const how = name || cell('찾는 규칙')
      const h = howOf(how)
      return { how, h, cell, body: cell(name && h ? SHEET_BODY[h] : '찾을 내용') }
    }),
  )
  const written = lines.filter(({ cell }) => !cell('대상 이름').startsWith('(예시)'))
  if (!written.length) throw new Error('작성된 대상 없음')
  if (written.length > MAX_ROWS) throw new Error(`한 번에 ${MAX_ROWS}개까지`)
  const seen = [...items]
  return written.map(({ how, h, cell, body }, i) => {
    const isList = h === 'word' || h === 'shape'
    const kind = cell('카테고리')
    const category = CATEGORIES.find((c) => c === kind)
    const place = cell('가드레일')
    const guard = guards.find(({ name }) => name === place)
    const g: Item = {
      ...EMPTY,
      id: -1 - i, // 이름이 겹치는지 볼 때 서로 다른 항목이 되게 한다
      name: cell('대상 이름'),
      category: category ?? EMPTY.category,
      guard: guard?.id,
      how: h ?? 'shape',
      body: isList ? body.replace(/;/g, ', ') : body,
      skip: cell('제외할 값').replace(/;/g, ', '),
      prompt: (h === 'ai' && cell('시스템 프롬프트')) || PROMPT,
    }
    const missing = !h ? `찾는 규칙 오류: ${how || '빈칸'}` : !category ? `카테고리 오류: ${kind || '빈칸'}` : !guard ? `가드레일 오류: ${place || '빈칸'}` : ''
    const bad = missing || wrong(g, seen)
    if (!bad) seen.push(g)
    return { g, bad }
  })
}

/** 서식을 채운 파일로 여러 항목을 한 번에 넣는다. 틀린 줄은 이유를 보여주고 뺀다 */
export function FileForm({
  items,
  guards,
  onClose,
  onAdd,
}: {
  items: Item[]
  guards: GuardName[]
  onClose: () => void
  onAdd: (list: Item[]) => Promise<void>
}) {
  const [fileName, setFileName] = useState('')
  const [rows, setRows] = useState<FileRow[]>([])
  const { isSending, error, setError, send } = useSend()
  const [isOver, setIsOver] = useState(false)
  const good = rows.filter((r) => !r.bad)
  async function read(file?: File) {
    if (!file) return
    setFileName(file.name)
    setRows([])
    setError('')
    if (file.size > 1_000_000) return setError('1MB 초과')
    try {
      setRows(await readItems(file, items, guards))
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
      <div className="account-buttons">
        <button type="button" className="rail-link" onClick={() => void saveForm(guards).catch(() => setError('서식을 받지 못함. 다시 시도'))}>
          <Download size={16} aria-hidden /> 엑셀 서식 다운로드
        </button>
        <button type="button" className="rail-link" onClick={() => saveJsonForm(guards)}>
          <Download size={16} aria-hidden /> JSON 서식 다운로드
        </button>
      </div>
      <label className={isOver ? 'file-drop dragging' : 'file-drop'}>
        <FileUp size={24} aria-hidden />
        <b>{fileName || '파일을 끌어다 놓거나 눌러서 선택'}</b>
        <span className="small muted">{fileName ? '다른 파일로 바꾸기' : 'XLSX, CSV, JSON'}</span>
        <input
          id="rail-file"
          type="file"
          accept=".xlsx,.csv,.json"
          aria-label="파일 선택"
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
              {bad && <span className="over small">{bad}</span>}
            </li>
          ))}
        </ul>
      )}
      <div className="security-actions">
        {rows.length > good.length && <span className="first muted rail-skipn">오류 {rows.length - good.length}개 제외</span>}
        <button type="button" onClick={onClose}>
          취소
        </button>
        <button type="button" className="primary" disabled={!good.length || isSending} onClick={() => void send(() => onAdd(good.map(({ g }) => g)))}>
          {good.length ? `${good.length}개 추가` : '추가'}
        </button>
      </div>
    </div>
  )
}

/** 목록에 없는 기본 제공 항목을 골라 넣는다 */
function LostForm({ lost, onClose, onAdd }: { lost: Item[]; onClose: () => void; onAdd: (list: Item[]) => Promise<void> }) {
  const [names, setNames] = useState<string[]>([])
  const { isSending, error, send } = useSend()
  return (
    <div className="rail-form">
      <ul className="issue-aliases rail-ready">
        {lost.map((i) => (
          <li key={i.name}>
            <label>
              <input
                type="checkbox"
                checked={names.includes(i.name)}
                onChange={(e) => setNames(e.target.checked ? [...names, i.name] : names.filter((name) => name !== i.name))}
              />
              <span>
                {i.name} <span className="small muted">{i.body}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      <p className="small muted rail-users">추가 후 가드레일에 담아야 검사 시작</p>
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      <div className="security-actions">
        <button type="button" onClick={onClose}>
          취소
        </button>
        <button
          type="button"
          className="primary"
          disabled={!names.length || isSending}
          onClick={() => void send(() => onAdd(lost.filter((i) => names.includes(i.name))))}
        >
          {names.length ? `${names.length}개 추가` : '추가'}
        </button>
      </div>
    </div>
  )
}

export function AddItems({
  items,
  guards,
  onClose,
  onAdd,
}: {
  items: Item[]
  guards: GuardName[]
  onClose: () => void
  onAdd: (list: Item[]) => Promise<void>
}) {
  const [tab, setTab] = useState<'new' | 'lost'>('new')
  const lost = lostItems(items)
  return (
    <Dialog title="검사 대상 추가" onClose={onClose}>
      {lost.length > 0 && (
        <div className="tabs rail-tabs">
          <button type="button" aria-pressed={tab === 'new'} onClick={() => setTab('new')}>
            직접 만들기
          </button>
          <button type="button" aria-pressed={tab === 'lost'} onClick={() => setTab('lost')}>
            기본 대상 {lost.length}
          </button>
        </div>
      )}
      {tab === 'new' && <ItemForm items={items} guards={guards} onClose={onClose} onSave={(i) => onAdd([i])} />}
      {tab === 'lost' && <LostForm lost={lost} onClose={onClose} onAdd={onAdd} />}
    </Dialog>
  )
}

export function PickItems({
  name,
  items,
  old,
  onClose,
  onPick,
}: {
  name: string
  items: Item[]
  old: Picked[]
  onClose: () => void
  onPick: (list: Picked[]) => void
}) {
  const [picked, setPicked] = useState(old.map(({ id }) => id))
  return (
    <Dialog title={`${name || '이름 없음'} 검사 대상 추가`} onClose={onClose}>
      <div className="rail-form">
        <PickList items={items} picked={picked} onPick={setPicked} />
        <div className="security-actions">
          <button type="button" onClick={onClose}>
            취소
          </button>
          <button type="button" className="primary" onClick={() => onPick(pickedOf(items, picked, old))}>
            {picked.length}개 담기
          </button>
        </div>
      </div>
    </Dialog>
  )
}

export function NewGuard({
  names,
  items,
  onClose,
  onSave,
}: {
  names: string[]
  items: Item[]
  onClose: () => void
  onSave: (name: string, items: Picked[]) => Promise<void>
}) {
  const [name, setName] = useState('')
  const [picked, setPicked] = useState<number[]>([])
  const { isSending, error, setError, send } = useSend()
  return (
    <Dialog title="새 가드레일" onClose={onClose}>
      <form
        className="rail-form"
        onSubmit={(e) => {
          e.preventDefault()
          const n = name.trim()
          if (!n) return setError('이름 입력 필요')
          if (names.includes(n)) return setError('같은 이름 있음')
          void send(() => onSave(n, pickedOf(items, picked, [])))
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
          <legend className="rail-legend">검사 대상 추가</legend>
          <PickList items={items} picked={picked} onPick={setPicked} />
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
          <button className="primary" disabled={isSending}>
            만들기
          </button>
        </div>
      </form>
    </Dialog>
  )
}
