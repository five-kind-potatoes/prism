import { ArrowDown, ArrowUp, Check, Minus, Search, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { type Absence, type Approver, type ApprovalStep, consoleApi, type PathKind } from './consoleApi'
import { timeLabel } from './format'

/** 결재경로의 구분. 순서와 규칙은 서버(app/security_exceptions.py)와 같아야 한다. pass는 다음 사람에게 넘기고, final은 최종 승인한다 */
const KINDS: { name: PathKind; type: 'pass' | 'final' | 'absent'; about: string }[] = [
  { name: '검토', type: 'pass', about: '확인 후 다음 사람에게 전달' },
  { name: '협조', type: 'pass', about: '다른 부서의 동의' },
  { name: '결재', type: 'final', about: '최종 승인' },
  { name: '전결', type: 'final', about: '위임받아 최종 승인' },
  { name: '대결', type: 'final', about: '부재중인 결재자 대신 최종 승인' },
  { name: '전대결', type: 'final', about: '부재중인 전결권자 대신 최종 승인' },
  { name: '공석', type: 'absent', about: '차례 건너뜀' },
]
const ABSENCES: Absence[] = ['연가', '출장', '교육']
const typeOf = (kind: PathKind) => KINDS.find(({ name }) => name === kind)!.type
const MAX_STEPS = 20

export type PathStep = Approver & { kind: PathKind; absence: Absence | null }
export const stepOf = (person: Approver, kind: PathKind): PathStep => ({ ...person, kind, absence: kind === '공석' ? ABSENCES[0] : null })
/** 신청하는 사람 혼자 결재까지 하는지 */
export const isSolo = (path: PathStep[], me: Approver) => path.filter(({ kind }) => kind !== '공석').every(({ id }) => id === me.id)
/** 예: 전결, 공석(연가) */
const kindLabel = ({ kind, absence }: { kind: PathKind; absence: Absence | null }) => (absence ? `${kind}(${absence})` : kind)
const placeOf = ({ team, position }: { team: string | null; position: string | null }) => [team, position].filter(Boolean).join(' · ')

/** 이대로 신청할 수 없는 까닭. 없으면 빈 글자 */
export function pathProblem(path: PathStep[]): string {
  const working = path.filter(({ kind }) => typeOf(kind) !== 'absent')
  const finals = working.filter(({ kind }) => typeOf(kind) === 'final')
  if (finals.length === 0) return '결재, 전결, 대결, 전대결 중 1명 필요'
  if (finals.length > 1) return '결재, 전결, 대결, 전대결은 합쳐서 1명만 가능'
  if (working.at(-1) !== finals[0]) return '검토와 협조는 최종 승인하는 사람보다 앞에만 가능'
  return ''
}

/** 결재할 사람과 순서, 구분을 정하는 칸 */
export function PathEditor({ me, path, onChange }: { me: Approver; path: PathStep[]; onChange: (path: PathStep[]) => void }) {
  const move = (from: number, to: number) => {
    const next = [...path]
    next.splice(to, 0, ...next.splice(from, 1))
    onChange(next)
  }
  const change = (step: PathStep, next: PathStep) => onChange(path.map((other) => (other === step ? next : other)))
  function add(person: Approver) {
    // 최종 승인할 사람이 이미 있으면 그 앞에서 검토하는 사람으로 넣는다
    const final = path.findIndex(({ kind }) => typeOf(kind) === 'final')
    if (final < 0) onChange([...path, stepOf(person, '결재')])
    // 본인은 최종 승인만 할 수 있어서 그 자리에 바꿔 넣는다
    else if (person.id === me.id) onChange(path.map((step, i) => (i === final ? stepOf(person, '결재') : step)))
    else onChange([...path.slice(0, final), stepOf(person, '검토'), ...path.slice(final)])
  }
  const problem = pathProblem(path)
  return (
    <fieldset className="path-editor">
      <legend>결재경로</legend>
      <ol>
        <li>
          <span className="path-kind">기안</span>
          <span>
            {me.name} <span className="muted small">{placeOf(me)}</span>
          </span>
        </li>
        {path.map((step, i) => (
          <li key={step.id}>
            <div className="path-kinds">
              <select aria-label={`${step.name} 구분`} value={step.kind} onChange={(event) => change(step, stepOf(step, event.target.value as PathKind))}>
                {KINDS.filter(({ type }) => type === 'final' || step.id !== me.id).map(({ name }) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
              {step.absence && (
                <select aria-label={`${step.name} 공석 사유`} value={step.absence} onChange={(event) => change(step, { ...step, absence: event.target.value as Absence })}>
                  {ABSENCES.map((name) => (
                    <option key={name}>{name}</option>
                  ))}
                </select>
              )}
            </div>
            <span>
              {step.name} <span className="muted small">{placeOf(step)}</span>
              <span className="muted small path-about">{KINDS.find(({ name }) => name === step.kind)!.about}</span>
            </span>
            <span className="path-buttons">
              <button type="button" className="icon" aria-label={`${step.name} 위로`} title="위로" disabled={i === 0} onClick={() => move(i, i - 1)}>
                <ArrowUp size={16} aria-hidden />
              </button>
              <button type="button" className="icon" aria-label={`${step.name} 아래로`} title="아래로" disabled={i === path.length - 1} onClick={() => move(i, i + 1)}>
                <ArrowDown size={16} aria-hidden />
              </button>
              <button type="button" className="icon" aria-label={`${step.name} 빼기`} title="빼기" onClick={() => onChange(path.filter((other) => other !== step))}>
                <X size={16} aria-hidden />
              </button>
            </span>
          </li>
        ))}
      </ol>
      {path.length < MAX_STEPS && <PersonSearch me={me} chosen={path.map(({ id }) => id)} onPick={add} />}
      {problem && <p className="small over">{problem}</p>}
    </fieldset>
  )
}

function PersonSearch({ me, chosen, onPick }: { me: Approver; chosen: number[]; onPick: (person: Approver) => void }) {
  const [text, setText] = useState('')
  const [found, setFound] = useState<Approver[] | null>(null)
  const [error, setError] = useState('')
  const query = text.trim()
  useEffect(() => {
    setFound(null)
    setError('')
    if (!query) return
    let isOld = false // 글자를 더 적은 뒤에 늦게 온 옛 결과를 버린다
    const timer = setTimeout(() => {
      consoleApi.findApprovers(query).then(
        (people) => !isOld && setFound(people),
        (reason: Error) => !isOld && setError(reason.message),
      )
    }, 200)
    return () => {
      isOld = true
      clearTimeout(timer)
    }
  }, [query])
  const shown = found?.filter(({ id }) => !chosen.includes(id))
  function pick(person: Approver) {
    onPick(person)
    setText('')
  }
  return (
    <div className="path-search">
      <Search size={16} aria-hidden />
      <input
        type="search"
        autoComplete="off"
        maxLength={50}
        aria-label="결재자 추가"
        placeholder="이름이나 팀으로 결재자 추가"
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
          event.preventDefault() // 신청이 보내지지 않게 한다
          if (shown?.length === 1) pick(shown[0])
        }}
      />
      {error && <p className="small over">{error}</p>}
      {shown?.length === 0 && <p className="small muted">{found!.length > 0 ? '이미 추가한 직원' : '찾은 직원 없음'}</p>}
      {shown && shown.length > 0 && (
        <ul aria-label="찾은 직원">
          {shown.map((person) => (
            <li key={person.id}>
              <button type="button" onClick={() => pick(person)}>
                {person.name} <span className="muted small">{[placeOf(person), person.id === me.id && '본인, 1인 결재'].filter(Boolean).join(' · ')}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

const STATUS = { waiting: '', pending: '처리 대기', approved: '승인', rejected: '반려', absent: '건너뜀' }

/** 누가 어디까지 처리했는지. 신청한 사람과 결재하는 사람이 같은 것을 본다 */
export function PathProgress({ drafter, request: r }: { drafter: string; request: { created_at: string; closed_at: string | null; status: string; steps: ApprovalStep[] } }) {
  return (
    <ol className="steps">
      <li className="done">
        <Check size={12} aria-hidden />
        <div>
          기안 {drafter} <span className="muted small">{timeLabel(r.created_at)}</span>
        </div>
      </li>
      {r.steps.map((step, i) => {
        const isAbsent = step.status === 'absent'
        return (
          <li key={i} className={{ pending: 'current', approved: 'done', rejected: 'stopped', waiting: '', absent: 'skipped' }[step.status]}>
            {step.status === 'approved' ? <Check size={12} aria-hidden /> : step.status === 'rejected' ? <X size={12} aria-hidden /> : isAbsent ? <Minus size={12} aria-hidden /> : <i />}
            <div>
              {kindLabel(step)} {step.name} <span className="muted small">{[placeOf(step), STATUS[step.status], step.at && timeLabel(step.at)].filter(Boolean).join(' · ')}</span>
            </div>
          </li>
        )
      })}
      {r.status === 'canceled' && (
        <li className="stopped">
          <X size={12} aria-hidden />
          <div>
            신청 취소 <span className="muted small">{timeLabel(r.closed_at!)}</span>
          </div>
        </li>
      )}
    </ol>
  )
}
