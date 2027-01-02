import { ArrowRight, Undo2 } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { ApplyDialog } from '../src/PolicyDialogs'
import { type Column, SortTable } from '../src/SortTable'
import { Dialog } from '../src/GuardDialogs'
import { answerOf, ConsentForm } from './consent'
import { type Company, type Gap, gapsOf, guardNames, GUARDS, MODELS, PEOPLE, REQUESTS, routed, SERVERS, toolKey, type State, storeKey } from './data'
import type { Page } from './main'

type Option = { value: string; name: string; about: string }
const Pick = ({ name, value, options, onPick }: { name: string; value: string; options: Option[]; onPick: (value: string) => void }) => (
  <div className="co-pick" role="radiogroup" aria-label={name}>
    {options.map((o) => (
      <label key={o.value}>
        <input type="radio" name={name} checked={value === o.value} onChange={() => onPick(o.value)} />
        <span>
          <b>{o.name}</b>
          <span className="muted">{o.about}</span>
        </span>
      </label>
    ))}
  </div>
)
const Flow = ({ steps }: { steps: ReactNode[] }) => (
  <ol className="co-flow">
    {steps.map((step, i) => (
      <li key={i}>
        {i > 0 && <ArrowRight size={16} aria-hidden />}
        <span>{step}</span>
      </li>
    ))}
  </ol>
)
/** 새로 막은 모델이나 도구를 지금 쓰는 팀 정책 */
const blockedFor = (state: State, before: Company, draft: Company) => {
  const off = (key: 'models' | 'tools') => before[key].filter((v) => !draft[key].includes(v))
  const hit = (all: { name: string; isOn: boolean }[], uses: (i: number) => string[] | null, gone: string[]) => all.filter((p, i) => p.isOn && uses(i)?.some((v) => gone.includes(v))).map((p) => p.name)
  const models = hit(state.llm, (i) => state.llm[i].models, off('models'))
  const tools = hit(state.mcp, (i) => state.mcp[i].tools, off('tools'))
  return [...(models.length ? [`막은 모델을 쓰는 정책: ${models.join(', ')}`] : []), ...(tools.length ? [`막은 도구를 쓰는 정책: ${tools.join(', ')}`] : [])]
}
const differ = (a: string[], b: string[]) => a.length !== b.length || a.some((v) => !b.includes(v))
const DAYS = { rewritten: [30, 90, 365], raw: [1, 3, 7] }

export const GAP_COLUMNS: Column<Gap>[] = [
  { name: '분류', size: 'c-gap', value: (g) => g.kind, show: (g) => <span className={`co-kind ${g.kind === '보안' ? 'safe' : ''}`}>{g.kind}</span> },
  { name: '부서', value: (g) => g.team, show: (g) => <b>{g.team}</b> },
  { name: '항목', value: (g) => g.what, show: (g) => g.what },
  { name: '기준', value: (g) => g.base, show: (g) => <span className="muted">{g.base}</span> },
  { name: '지금', value: (g) => g.now, show: (g) => <b className="co-now">{g.now}</b> },
  { name: '변경', size: 'c-who', value: (g) => g.edit.by, show: (g) => `${g.edit.by}, ${g.edit.at}` },
  { name: '사유', size: 'c-why', value: (g) => g.edit.why, show: (g) => <span className="two-lines">{g.edit.why}</span> },
]

function Rule({ title, about, list, picked, names, onPick }: { title: string; about: string; list: [id: string, name: string, note: string][]; picked: string[]; names: [on: string, off: string]; onPick: (ids: string[]) => void }) {
  return (
    <div role="group" aria-label={title}>
      <h3>{title}</h3>
      <p className="muted">{about}</p>
      <ul className="pol-rows" tabIndex={0}>
        {list.map(([id, name, note]) => (
          <li key={id}>
            <span>
              {name}
              <span className="muted">{note}</span>
            </span>
            <select aria-label={`${name} ${title} 기준`} value={picked.includes(id) ? 'on' : 'off'} onChange={(event) => onPick(event.target.value === 'on' ? [...picked, id] : picked.filter((v) => v !== id))}>
              <option value="on">{names[0]}</option>
              <option value="off">{names[1]}</option>
            </select>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function CompanyPage({ state, update, toast }: Page) {
  const [draft, setDraft] = useState(state.company)
  const [isApplying, setIsApplying] = useState(false)
  const [undoing, setUndoing] = useState<Gap | null>(null)
  const [isReading, setIsReading] = useState(false)
  const change = (more: Partial<Company>) => setDraft({ ...draft, ...more })
  const before = state.company
  const gaps = gapsOf(state)
  const changes = [
    differ(routed(draft), routed(before)) && '전자결재',
    (draft.prompt !== before.prompt || (draft.prompt === 'rewritten' && draft.rewrittenDays !== before.rewrittenDays) || (draft.prompt === 'raw' && draft.rawDays !== before.rawDays) || (draft.prompt !== 'none' && draft.training !== before.training)) && '프롬프트 저장',
    draft.budget !== before.budget && '예산 수정',
    draft.org !== before.org && '조직 수정',
    differ(draft.guards, before.guards) && '가드레일 기준',
    differ(draft.models, before.models) && '허용 모델',
    differ(draft.tools, before.tools) && '허용 도구',
  ].filter((text) => text !== false)
  const locks = (kind: 'budget' | 'org', name: Gap['kind']) => draft[kind] === 'lock' && before[kind] === 'edit' && gaps.some((g) => g.kind === name)
  const restore = (gap: Gap, why: string) => {
    const id = gap.teamIds[0]
    update((s) => (gap.kind === '예산' ? { ...s, budgets: { ...s.budgets, [id]: { ...s.budgets[id], now: s.budgets[id].synced, edit: undefined } } } : { ...s, orgs: s.orgs.filter((o) => o.id !== id) }), { what: gap.team, text: `${gap.what} 연동 값으로 되돌림`, why })
    toast(`${gap.team} ${gap.what} 되돌림`)
  }
  const Synced = ({ kind, system }: { kind: '예산' | '조직'; system: string }) => {
    const mine = gaps.filter((g) => g.kind === kind)
    const isLocked = draft[kind === '예산' ? 'budget' : 'org'] === 'lock'
    return (
      <div className="co-synced">
        <div className="row">
          <h3>
            연동 값과 다름 <span className={mine.length ? 'co-now' : 'muted'}>{mine.length}건</span>
          </h3>
          {isLocked && mine.length > 0 ? <b className="co-turn">적용하면 {mine.length}건이 연동 값으로 돌아감</b> : <span className="muted">{system}, 오늘 09:00 연동</span>}
        </div>
        <div className="co-scroll" tabIndex={0} role="region" aria-label={`${kind} 연동 값과 다름`}>
          {mine.length === 0 ? (
            <p className="muted home-empty">모두 연동 값과 같음</p>
          ) : (
            <SortTable
              rows={mine}
              keyOf={(g) => g.key}
              columns={[...GAP_COLUMNS.slice(1), { name: '되돌리기', size: 'c-undo', value: () => null, show: (g) => <button className="icon" aria-label={`${g.team} 연동 값으로 되돌리기`} title="연동 값으로 되돌리기" onClick={() => setUndoing(g)}><Undo2 size={16} aria-hidden /></button> }]}
            />
          )}
        </div>
      </div>
    )
  }
  return (
    <div className="pol">
      <section className="card pol-head" aria-label="전사 정책">
        <div className="pol-fields">
          <h2>전사 정책</h2>
          <div className="pol-apply">
            <span className="muted">{changes.length ? `적용하지 않은 변경 ${changes.length}개` : '모두 적용됨'}</span>
            <button disabled={!changes.length} onClick={() => setDraft(before)}>
              되돌리기
            </button>
            <button className="primary" disabled={!changes.length} onClick={() => setIsApplying(true)}>
              적용하기
            </button>
          </div>
        </div>
      </section>
      <section className="card" aria-label="회사 기준">
        <h2>회사 기준</h2>
        <div className="co-rules">
          <Rule title="가드레일" about="모든 팀이 항상 검사, 팀은 더하기만" list={GUARDS.map((g) => [g.id, g.name, g.items.map((i) => i.name).join(', ')])} picked={draft.guards} names={['항상 검사', '팀에서 선택']} onPick={(guards) => change({ guards })} />
          <Rule title="AI 모델" about="허용한 모델 안에서 팀이 선택" list={MODELS.map((m) => [m.alias, m.alias, m.model])} picked={draft.models} names={['허용', '막기']} onPick={(models) => change({ models })} />
          <Rule title="MCP 도구" about="허용한 도구 안에서 팀이 선택" list={SERVERS.flatMap((s) => s.tools.map((t): [string, string, string] => [toolKey(s.id, t.name), `${s.name} ${t.about}`, t.isWrite ? '쓰기' : '읽기']))} picked={draft.tools} names={['허용', '막기']} onPick={(tools) => change({ tools })} />
        </div>
      </section>
      <div className="pol-two co-top">
        <section className="card" aria-label="전자결재">
          <h2>전자결재</h2>
          <Pick
            name="전자결재"
            value={draft.approval}
            onPick={(approval) => change({ approval: approval as Company['approval'] })}
            options={[
              { value: 'on', name: '사용', about: '결재경로를 거칠 신청 선택' },
              { value: 'off', name: '사용 안 함', about: '결재경로 없이 바로 관리자 승인' },
            ]}
          />
          {REQUESTS.map((r) => {
            const isRouted = routed(draft).includes(r.id)
            return (
              <div key={r.id} className="co-request">
                <div className="row">
                  <h3>{r.name} 신청</h3>
                  <select
                    aria-label={`${r.name} 신청 승인 방식`}
                    disabled={draft.approval === 'off'}
                    value={isRouted ? 'on' : 'off'}
                    onChange={(event) => {
                      const ids = event.target.value === 'on' ? [...draft.routed, r.id] : draft.routed.filter((id) => id !== r.id)
                      // 결재경로를 거치는 신청이 없으면 전자결재를 안 쓰는 것과 같다
                      change(ids.length ? { routed: ids } : { approval: 'off' })
                    }}
                  >
                    <option value="on">결재경로 거침</option>
                    <option value="off">바로 관리자 승인</option>
                  </select>
                </div>
                <Flow steps={isRouted ? ['신청', '결재경로', '관리자 승인', '적용'] : ['신청', '관리자 승인', '적용']} />
              </div>
            )
          })}
        </section>
        <section className="card" aria-label="프롬프트 저장">
          <h2>프롬프트 저장</h2>
          <Pick
            name="프롬프트 저장"
            value={draft.prompt}
            onPick={(prompt) => change({ prompt: prompt as Company['prompt'] })}
            options={[
              { value: 'none', name: '저장 안 함', about: '시각, 모델, 비용만 기록' },
              { value: 'rewritten', name: '바꿔 쓴 문장만 (추천)', about: '뜻만 남긴 새 문장과 품질 점수' },
              { value: 'raw', name: '원문', about: '암호화하고 기간 뒤 삭제' },
            ]}
          />
          <dl className="co-facts">
            <div>
              <dt>저장되는 모습</dt>
              <dd>{{ none: '없음', rewritten: '거래처에 견적 지연을 사과하는 메일 써줘', raw: '한빛전자 김민수 과장에게 3억 2천만 원 견적 지연 사과 메일 써줘' }[draft.prompt]}</dd>
            </div>
            <div>
              <dt>처리</dt>
              <dd>{{ none: '-', rewritten: '사내 AI가 바꿔 쓰고 원문은 바로 삭제', raw: '암호화해 저장' }[draft.prompt]}</dd>
            </div>
            <div>
              <dt>저장에서 뺄 질문</dt>
              <dd>{{ none: '-', rewritten: '기밀 70점 초과', raw: '없음' }[draft.prompt]}</dd>
            </div>
            <div>
              <dt>보관 기간</dt>
              <dd>
                {draft.prompt === 'none' ? (
                  '-'
                ) : (
                  <select aria-label="보관 기간" value={draft.prompt === 'raw' ? draft.rawDays : draft.rewrittenDays} onChange={(event) => change({ [draft.prompt === 'raw' ? 'rawDays' : 'rewrittenDays']: Number(event.target.value) })}>
                    {DAYS[draft.prompt].map((d) => (
                      <option key={d} value={d}>
                        {d === 365 ? '1년' : `${d}일`}
                      </option>
                    ))}
                  </select>
                )}
              </dd>
            </div>
          </dl>
          <dl className="co-facts co-more">
            <div>
              <dt>보안 AI 학습에 이용</dt>
              <dd>
                {draft.prompt === 'none' ? (
                  '-'
                ) : (
                  <select className="co-long" aria-label="보안 AI 학습에 이용" value={draft.training ? 'on' : 'off'} onChange={(event) => change({ training: event.target.value === 'on' })}>
                    <option value="on">따로 동의받고 이용</option>
                    <option value="off">이용 안 함</option>
                  </select>
                )}
              </dd>
            </div>
            <div>
              <dt>직원 동의</dt>
              <dd>
                {draft.prompt === 'none' ? (
                  '-'
                ) : storeKey(draft) !== storeKey(before) ? (
                  <button onClick={() => setIsReading(true)}>동의서 미리 보기</button>
                ) : (
                  <a href="#consent">
                    {answerOf(state)?.safety ? 1 : 0}/{Object.values(PEOPLE).reduce((a, b) => a + b)}명 동의, 동의서 보기
                  </a>
                )}
              </dd>
            </div>
          </dl>
        </section>
      </div>
      <section className="card co-wide" aria-label="예산 수정">
        <h2>예산 수정</h2>
        <Pick
          name="예산 수정"
          value={draft.budget}
          onPick={(budget) => change({ budget: budget as Company['budget'] })}
          options={[
            { value: 'lock', name: '연동 값으로 고정', about: '재무 시스템에서만 변경' },
            { value: 'edit', name: '관리자 수정 허용', about: '고친 값은 다음 연동 때도 유지' },
          ]}
        />
        <Synced kind="예산" system="재무 시스템" />
      </section>
      <section className="card co-wide" aria-label="조직 수정">
        <h2>조직 수정</h2>
        <Pick
          name="조직 수정"
          value={draft.org}
          onPick={(org) => change({ org: org as Company['org'] })}
          options={[
            { value: 'lock', name: '연동 값으로 고정', about: '인사 시스템에서만 변경' },
            { value: 'edit', name: '관리자 수정 허용', about: '고친 값은 다음 연동 때도 유지' },
          ]}
        />
        <Synced kind="조직" system="인사 시스템" />
      </section>
      {undoing && (
        <ApplyDialog
          policy={`${undoing.team} ${undoing.what}`}
          changes={[`${undoing.now}에서 ${undoing.base} 값으로 되돌림`]}
          warnings={[]}
          onClose={() => setUndoing(null)}
          onApply={async (why) => {
            setUndoing(null)
            restore(undoing, why)
          }}
        />
      )}
      {isReading && (
        <Dialog title="직원 동의서 미리 보기" onClose={() => setIsReading(false)}>
          <p className="cs-draft">초안, 법률 검토 전</p>
          <ConsentForm company={draft} />
        </Dialog>
      )}
      {isApplying && (
        <ApplyDialog
          policy="전사 정책"
          changes={changes}
          warnings={[
            ...before.guards.filter((id) => !draft.guards.includes(id)).map((id) => `${guardNames([id])}: 직접 더한 팀만 검사`),
            ...draft.guards.filter((id) => !before.guards.includes(id)).map((id) => `${guardNames([id])}: 모든 팀에서 검사`),
            ...blockedFor(state, before, draft),
            ...REQUESTS.filter((r) => routed(before).includes(r.id) && !routed(draft).includes(r.id)).map((r) => `${r.name}: 새 신청부터 바로 관리자 승인, 진행 중인 결재는 그대로 진행`),
            ...(draft.prompt !== 'none' && storeKey(draft) !== storeKey(before) ? ['직원이 다음에 로그인할 때 동의창 표시, 동의한 직원의 질문만 저장'] : []),
            ...(draft.prompt === 'none' && before.prompt !== 'none' ? ['저장된 질문 모두 삭제'] : []),
            ...(locks('budget', '예산') ? ['관리자가 고친 예산이 연동 값으로 돌아감'] : []),
            ...(locks('org', '조직') ? ['관리자가 고친 조직이 연동 값으로 돌아감'] : []),
          ]}
          onClose={() => setIsApplying(false)}
          onApply={async (why) => {
            const reset = (s: State): State => ({
              ...s,
              company: draft,
              budgets: draft.budget === 'lock' ? Object.fromEntries(Object.entries(s.budgets).map(([id, b]) => [id, { ...b, now: b.synced, edit: undefined }])) : s.budgets,
              orgs: draft.org === 'lock' ? [] : s.orgs,
            })
            update(reset, { what: '전사 정책', text: changes.join(', '), why })
            setIsApplying(false)
            toast('적용 완료')
          }}
        />
      )}
    </div>
  )
}
