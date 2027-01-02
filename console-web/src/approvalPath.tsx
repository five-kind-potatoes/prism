import { ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, Check, ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { type Absence, type ApprovalGroup, type Approver, type ApproverTeam, type ApprovalStep, consoleApi, type PathBody, type PathKind } from './consoleApi'
import { dayLabel, timeLabel } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { TeamTree } from './TeamTree'

/** 결재경로의 구분. 순서와 규칙은 서버(app/approval_path.py)와 같아야 한다. pass는 다음 사람에게 넘기고, final은 결재를 끝내고 마지막 담당자에게 넘긴다 */
const KINDS: { name: PathKind; type: 'pass' | 'final' | 'absent'; about: string }[] = [
  { name: '검토', type: 'pass', about: '확인 후 다음 사람에게 전달' },
  { name: '협조', type: 'pass', about: '다른 부서의 동의' },
  { name: '결재', type: 'final', about: '최종 결재' },
  { name: '전결', type: 'final', about: '위임받아 최종 결재' },
  { name: '대결', type: 'final', about: '부재중인 결재자 대신 최종 결재' },
  { name: '전대결', type: 'final', about: '부재중인 전결권자 대신 최종 결재' },
  { name: '공석', type: 'absent', about: '차례 건너뜀' },
]
const ABSENCES: Absence[] = ['연가', '출장', '교육']
const typeOf = (kind: PathKind) => KINDS.find(({ name }) => name === kind)!.type
const MAX_STEPS = 20

export type PathStep = Approver & { kind: PathKind; absence: Absence | null }
export const stepOf = (person: Approver, kind: PathKind, absence: Absence = ABSENCES[0]): PathStep => ({ ...person, kind, absence: kind === '공석' ? absence : null })
/** 서버에 보내는 모양 */
export const pathBody = (path: PathStep[]): PathBody => path.map(({ id, kind, absence }) => ({ account_id: id, kind, absence }))
/** 신청하는 사람 혼자 결재까지 하는지 */
export const isSolo = (path: PathStep[], me: Approver) => path.filter(({ kind }) => kind !== '공석').every(({ id }) => id === me.id)
/** 예: 전결, 공석(연가) */
const kindLabel = ({ kind, absence }: { kind: PathKind; absence: Absence | null }) => (absence ? `${kind}(${absence})` : kind)
const placeOf = ({ team, position }: { team: string | null; position: string | null }) => [team, position].filter(Boolean).join(' · ')

/** 이대로 신청할 수 없는 까닭. 없으면 빈 글자 */
export function pathProblem(path: PathStep[]): string {
  const working = path.filter(({ kind }) => typeOf(kind) !== 'absent')
  const finals = working.filter(({ kind }) => typeOf(kind) === 'final')
  if (finals.length === 0) return '최종 결재자 없음 (결재·전결·대결·전대결)'
  if (finals.length > 1) return '최종 결재자 중복 (1명만 가능)'
  if (working.at(-1) !== finals[0]) return '최종 결재자 뒤에 검토·협조 불가'
  return ''
}

/** 신청 창에서 지금 정한 결재경로를 보여 준다 */
export function PathSummary({ me, path }: { me: Approver; path: PathStep[] }) {
  return (
    <ol className="path-list">
      {[{ id: 0, label: '기안', person: me }, ...path.map((step) => ({ id: step.id, label: kindLabel(step), person: step }))].map(({ id, label, person }) => (
        <li key={id}>
          <span className="path-kind">{label}</span>
          <span>
            {person.name} <span className="muted small">{placeOf(person)}</span>
          </span>
        </li>
      ))}
    </ol>
  )
}

/** 위 조직 바로 아래에 아래 조직이 오게 늘어놓는다. depth는 들여 쓸 칸 수 */
export function treeOf(teams: ApproverTeam[], parent: number | null = null, depth = 0): (ApproverTeam & { depth: number })[] {
  return teams.filter(({ parent_id }) => parent_id === parent).flatMap((team) => [{ ...team, depth }, ...treeOf(teams, team.id, depth + 1)])
}

/** 결재경로를 정하는 팝업. 위에서 직원과 구분을 고르고, 아래 표에 넣어 순서를 정한다 */
export function PathDialog({ me, onPick, onClose, ...props }: { me: Approver; path: PathStep[]; onPick: (path: PathStep[]) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [path, setPath] = useState(props.path)
  // 직원 목록이나 결재경로에서 고른 한 사람. 결재경로에서 고르면 구분을 바꾼다
  const [person, setPerson] = useState<Approver | null>(null)
  const [stepId, setStepId] = useState<number | null>(null)
  const [nextKind, setNextKind] = useState<PathKind>(props.path.length > 0 ? '검토' : '결재')
  const [nextAbsence, setNextAbsence] = useState<Absence>(ABSENCES[0])
  const [byGroup, setByGroup] = useState(false)
  const [group, setGroup] = useState<ApprovalGroup | null>(null)
  const groups = useLoad(consoleApi.approvalGroups)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  const at = path.findIndex(({ id }) => id === stepId)
  const step = path[at]
  const kind = step?.kind ?? nextKind
  const absence = step ? step.absence : nextAbsence
  const who = step ?? person
  const problem = pathProblem(path)

  function setKind(kind: PathKind, absence: Absence) {
    if (step) return setPath(path.map((other) => (other === step ? stepOf(step, kind, absence) : other)))
    setNextKind(kind)
    setNextAbsence(absence)
  }
  function add(picked: Approver) {
    if (path.length >= MAX_STEPS || path.some(({ id }) => id === picked.id)) return
    // 본인은 최종 결재만 할 수 있다
    const added = stepOf(picked, picked.id === me.id && typeOf(nextKind) !== 'final' ? '결재' : nextKind, nextAbsence)
    // 검토와 협조는 최종 결재하는 사람 앞에 넣는다
    const final = path.findIndex((other) => typeOf(other.kind) === 'final')
    const place = final < 0 || typeOf(added.kind) === 'final' ? path.length : final
    const next = [...path.slice(0, place), added, ...path.slice(place)]
    setPath(next)
    setPerson(null)
    setNextKind(next.some((other) => typeOf(other.kind) === 'final') ? '검토' : '결재')
  }
  /** 지금 정한 경로를 비우고 그룹의 경로로 바꾼다 */
  function loadGroup(picked: ApprovalGroup) {
    setPath(picked.steps)
    setStepId(null)
    setNextKind(picked.steps.some((other) => typeOf(other.kind) === 'final') ? '검토' : '결재')
  }
  function switchTab(byGroup: boolean) {
    setByGroup(byGroup)
    setPerson(null)
    setGroup(null)
  }
  function remove() {
    setPath(path.filter((other) => other !== step))
    setStepId(null)
  }
  function move(to: number) {
    const next = path.filter((other) => other !== step)
    next.splice(to, 0, step)
    setPath(next)
  }
  const orders = [
    { name: '맨 위로', Icon: ArrowUpToLine, to: 0 },
    { name: '위로', Icon: ArrowUp, to: at - 1 },
    { name: '아래로', Icon: ArrowDown, to: at + 1 },
    { name: '맨 아래로', Icon: ArrowDownToLine, to: path.length - 1 },
  ]
  return (
    <dialog ref={dialog} className="path-dialog" onClose={onClose} aria-labelledby="path-title">
      <h2 id="path-title">결재경로 지정</h2>
      <div className="tabs" role="group" aria-label="고르는 방법">
        <button type="button" aria-pressed={!byGroup} onClick={() => switchTab(false)}>
          조직도
        </button>
        <button type="button" aria-pressed={byGroup} onClick={() => switchTab(true)}>
          보고경로그룹
        </button>
      </div>
      <div className="path-top">
        {byGroup ? (
          <GroupFinder groups={groups} picked={group} onPick={setGroup} onLoad={loadGroup} />
        ) : (
          <PeopleFinder
            me={me}
            chosen={path.map(({ id }) => id)}
            picked={person?.id}
            onPick={(found) => {
              setPerson(found)
              setStepId(null)
            }}
            onAdd={add}
          />
        )}
        <fieldset className="path-kinds">
          <legend>구분{who && ` · ${who.name}`}</legend>
          {KINDS.map(({ name, type, about }) => (
            <label key={name} title={about}>
              <input type="radio" name="path-kind" checked={kind === name} disabled={who?.id === me.id && type !== 'final'} onChange={() => setKind(name, absence ?? ABSENCES[0])} />
              {name}
            </label>
          ))}
          {kind === '공석' && (
            <select aria-label="공석 사유" value={absence ?? ''} onChange={(event) => setKind('공석', event.target.value as Absence)}>
              {ABSENCES.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          )}
        </fieldset>
      </div>
      <div className="path-arrows">
        {byGroup ? (
          <button type="button" disabled={!group || group.steps.length === 0} onClick={() => group && loadGroup(group)}>
            <ChevronDown size={16} aria-hidden /> 불러오기
          </button>
        ) : (
          <button type="button" disabled={!person || path.length >= MAX_STEPS} onClick={() => person && add(person)}>
            <ChevronDown size={16} aria-hidden /> 추가
          </button>
        )}
        <button type="button" disabled={!step} onClick={remove}>
          <ChevronUp size={16} aria-hidden /> 빼기
        </button>
      </div>
      <div className="path-bottom">
        <div className="path-table">
          <table>
            <thead>
              <tr>
                <th>순서</th>
                <th>부서</th>
                <th>직위</th>
                <th>성명</th>
                <th>구분</th>
              </tr>
            </thead>
            <tbody>
              <tr className="muted">
                <td>1</td>
                <td>{me.team}</td>
                <td>{me.position}</td>
                <td>{me.name}</td>
                <td>기안</td>
              </tr>
              {path.map((row, i) => (
                <tr
                  key={row.id}
                  className={row === step ? 'picked' : undefined}
                  onClick={() => {
                    setStepId(row.id)
                    setPerson(null)
                  }}
                >
                  <td>{i + 2}</td>
                  <td>{row.team}</td>
                  <td>{row.position}</td>
                  <td>
                    <button type="button" className="link" aria-pressed={row === step}>
                      {row.name}
                    </button>
                  </td>
                  <td>{kindLabel(row)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="path-orders">
          {orders.map(({ name, Icon, to }) => (
            <button key={name} type="button" className="icon" aria-label={name} title={name} disabled={!step || to === at || to < 0 || to >= path.length} onClick={() => move(to)}>
              <Icon size={16} aria-hidden />
            </button>
          ))}
        </div>
      </div>
      {problem ? <p className="small over">{problem}</p> : <SaveGroup path={path} onSaved={groups.retry} />}
      <div className="actions">
        <button type="button" onClick={() => dialog.current?.close()}>
          취소
        </button>
        <button
          type="button"
          className="primary"
          disabled={problem !== ''}
          onClick={() => {
            onPick(path)
            dialog.current?.close()
          }}
        >
          확인
        </button>
      </div>
    </dialog>
  )
}

/** 지금 정한 경로에 이름을 붙여 저장한다 */
function SaveGroup({ path, onSaved }: { path: PathStep[]; onSaved: () => void }) {
  const [name, setName] = useState('')
  const [saved, setSaved] = useState('')
  const { isSending, error, setError, send } = useSend()
  return (
    <form
      className="path-save"
      onSubmit={(event) => {
        event.preventDefault()
        void send(async () => {
          await consoleApi.saveApprovalGroup(name.trim(), pathBody(path))
          setSaved(name.trim())
          setName('')
          onSaved()
        })
      }}
    >
      <input
        maxLength={50}
        autoComplete="off"
        aria-label="그룹 이름"
        placeholder="새 그룹 이름"
        value={name}
        onChange={(event) => {
          setName(event.target.value)
          setSaved('')
          setError('')
        }}
      />
      <button type="submit" disabled={isSending || !name.trim()}>
        그룹 저장
      </button>
      <p role="status" className={`small ${error ? 'over' : 'muted'}`}>
        {error || (saved && `${saved} 저장 완료`)}
      </p>
    </form>
  )
}

/** 저장해 둔 경로를 고르고 담긴 사람을 본다. 두 번 누르면 바로 불러온다 */
function GroupFinder(props: {
  groups: ReturnType<typeof useLoad<ApprovalGroup[]>>
  picked: ApprovalGroup | null
  onPick: (group: ApprovalGroup | null) => void
  onLoad: (group: ApprovalGroup) => void
}) {
  const { groups, picked, onPick, onLoad } = props
  const [isDeleting, setIsDeleting] = useState(false)
  const { isSending, error, send } = useSend()
  return (
    <div className="path-finder">
      <section aria-label="그룹" className="path-box">
        <h3>그룹명</h3>
        {(!groups.data || groups.error) && <Waiting {...groups} />}
        {groups.data?.length === 0 && <p className="small muted">저장한 그룹 없음</p>}
        <ul>
          {groups.data?.map((group) => (
            <li key={group.id}>
              <button
                type="button"
                aria-pressed={group.id === picked?.id}
                onClick={() => {
                  onPick(group)
                  setIsDeleting(false)
                }}
                onDoubleClick={() => group.steps.length > 0 && onLoad(group)}
              >
                {group.name} <span className="muted small">{dayLabel(group.created_at)}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
      <section aria-label="그룹의 결재경로" className="path-box">
        <h3>결재경로</h3>
        {picked && (
          <>
            <ul className="path-group">
              {picked.steps.map((step) => (
                <li key={step.id}>
                  {kindLabel(step)} {step.name} <span className="muted small">{placeOf(step)}</span>
                </li>
              ))}
            </ul>
            {picked.missing.length > 0 && <p className="small over">계정 중지로 제외: {picked.missing.join(', ')}</p>}
            {error && <p className="small over">{error}</p>}
            <p>
              <button
                type="button"
                className="small"
                disabled={isSending}
                onClick={() => {
                  if (!isDeleting) return setIsDeleting(true)
                  void send(async () => {
                    await consoleApi.deleteApprovalGroup(picked.id)
                    onPick(null)
                    groups.retry()
                  })
                }}
              >
                {isDeleting ? '삭제 확인' : '그룹 삭제'}
              </button>
            </p>
          </>
        )}
      </section>
    </div>
  )
}

/** 조직도에서 조직을 고르거나 글자로 찾아 직원 목록을 보여 준다. 두 번 누르면 바로 넣는다 */
function PeopleFinder(props: { me: Approver; chosen: number[]; picked?: number; onPick: (person: Approver) => void; onAdd: (person: Approver) => void }) {
  const { me, chosen, picked, onPick, onAdd } = props
  const teams = useLoad(consoleApi.approverTeams)
  const [teamId, setTeamId] = useState<number | null>(null)
  const [text, setText] = useState('')
  const [found, setFound] = useState<Approver[] | null>(null)
  const [error, setError] = useState('')
  const query = text.trim()
  // 처음에는 내 조직을 보여 준다
  const shownTeam = teamId ?? teams.data?.find(({ name }) => name === me.team)?.id ?? null
  useEffect(() => {
    setFound(null)
    setError('')
    const by = query || shownTeam
    if (!by) return
    let isOld = false // 글자를 더 적은 뒤에 늦게 온 옛 결과를 버린다
    const timer = setTimeout(
      () => {
        consoleApi.findApprovers(by).then(
          (people) => !isOld && setFound(people),
          (reason: Error) => !isOld && setError(reason.message),
        )
      },
      query ? 200 : 0,
    )
    return () => {
      isOld = true
      clearTimeout(timer)
    }
  }, [query, shownTeam])
  return (
    <div className="path-finder">
      <div className="path-search">
        <Search size={16} aria-hidden />
        <input type="search" autoFocus autoComplete="off" maxLength={50} aria-label="직원 찾기" placeholder="이름·부서·직위 검색" value={text} onChange={(event) => setText(event.target.value)} />
      </div>
      <section aria-label="조직도" className="path-box">
        <h3>조직도</h3>
        {teams.data && (
          <TeamTree
            teams={teams.data}
            pickedIds={shownTeam === null ? [] : [shownTeam]}
            row={({ id, name }) => (
              <button
                type="button"
                aria-pressed={!query && id === shownTeam}
                onClick={() => {
                  setTeamId(id)
                  setText('')
                }}
              >
                {name}
              </button>
            )}
          />
        )}
        {teams.error && <p className="small over">{teams.error}</p>}
      </section>
      <section aria-label="직원" className="path-box">
        <h3>{query ? '찾은 직원' : '직원'}</h3>
        <ul>
          {found?.map((person) => {
            const isChosen = chosen.includes(person.id)
            return (
              <li key={person.id}>
                <button type="button" disabled={isChosen} aria-pressed={person.id === picked} onClick={() => onPick(person)} onDoubleClick={() => onAdd(person)}>
                  {person.name} <span className="muted small">{[query ? placeOf(person) : person.position, person.id === me.id && '본인', isChosen && '추가됨'].filter(Boolean).join(' · ')}</span>
                </button>
              </li>
            )
          })}
        </ul>
        {error && <p className="small over">{error}</p>}
        {found?.length === 0 && <p className="small muted">직원 없음</p>}
      </section>
    </div>
  )
}

const STATUS = { waiting: '', pending: '처리 대기', approved: '승인', rejected: '반려', absent: '건너뜀' }

/** 결재경로를 거치는 신청. admin은 결재가 끝난 뒤 마지막으로 승인하는 사람이다 */
export type Paper = { steps: ApprovalStep[]; status: 'pending' | 'approved' | 'rejected' | 'canceled'; state: string; decided_by: string | null; created_at: string; closed_at: string | null }
export type Admin = '보안 관리자' | '예산 담당자'

/** 지금 결재하는 사람 다음에 처리할 사람 */
export function nextOf({ steps }: Paper, admin: Admin): string {
  const next = steps.slice(steps.findIndex(({ status }) => status === 'pending') + 1).find(({ status }) => status === 'waiting')
  return next ? `${next.kind} ${next.name}` : `${admin} 승인`
}
/** 지금 처리할 차례인 사람. 끝난 신청은 마지막으로 처리한 사람 */
export function reviewerOf(r: Paper, admin: Admin): { name: string; position?: string | null } | undefined {
  if (r.state === 'review' || r.decided_by) return { name: r.decided_by ?? admin }
  return pendingStep(r.steps) ?? r.steps.findLast(({ status }) => status === 'approved' || status === 'rejected')
}
export const pendingStep = (steps: ApprovalStep[]) => steps.find(({ status }) => status === 'pending')

/** 누가 어디까지 처리했는지를 결재칸으로 보인다. 신청한 사람과 결재하는 사람이 같은 것을 본다 */
export function PathProgress({ drafter, request: r, admin }: { drafter: string; request: Paper; admin: Admin }) {
  const last = r.decided_by ? (r.status === 'rejected' ? 'rejected' : 'approved') : r.state === 'review' ? 'pending' : 'waiting'
  return (
    <ol className="sign-boxes" aria-label="결재경로">
      <SignBox kind="기안" name={drafter} status="approved" label="신청" at={r.created_at} />
      {r.steps.map((step, i) => (
        <SignBox key={i} kind={kindLabel(step)} name={step.name} place={placeOf(step)} status={step.status} label={STATUS[step.status]} at={step.at} />
      ))}
      {/* 결재에서 반려됐거나, 관리자 승인이 생기기 전에 허용된 신청에는 없다 */}
      {(r.decided_by || r.status === 'pending') && <SignBox kind="관리자 승인" name={r.decided_by ?? admin} status={last} label={STATUS[last]} at={r.decided_by && r.closed_at} />}
      {r.status === 'canceled' && <SignBox kind="기안" name={drafter} status="rejected" label="신청 취소" at={r.closed_at} />}
    </ol>
  )
}

function SignBox({ kind, name, place, status, label, at }: { kind: string; name: string; place?: string; status: ApprovalStep['status']; label: string; at: string | null }) {
  return (
    <li className={status} aria-current={status === 'pending' ? 'step' : undefined}>
      <span className="sign-kind">{kind}</span>
      <b>{name}</b>
      <span className="small muted">{place}</span>
      <span className="small sign-state">
        {status === 'approved' && <Check size={14} aria-hidden />}
        {status === 'rejected' && <X size={14} aria-hidden />}
        {label}
      </span>
      <span className="small muted">{at && timeLabel(at)}</span>
    </li>
  )
}
