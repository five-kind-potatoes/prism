import { Plus, Upload } from 'lucide-react'
import { type FormEvent, Fragment, useEffect, useRef, useState } from 'react'
import { type Account, type AdminAction, consoleApi, type Place, type Position, type Team } from './consoleApi'
import { dayLabel, dayOf, exactTime, timeLabel, today } from './format'
import { HrLock } from './HrLock'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { pageLink } from './menu'
import { type Made, NewAccountsDialog, Passwords } from './NewAccountsDialog'
import { usePeopleFilter } from './peopleFilter'
import { hasScope, roleName } from './roles'
import { RosterDialog } from './RosterDialog'
import { Frame } from './SecurityDialog'
import { SecurityRecords } from './SecurityRecords'
import { type Column, SortTable } from './SortTable'
import { useSuspendPeriod } from './SuspendPeriod'

export const ACCOUNT_PAGE = '조직/사용자관리'
export const PERMISSION_PAGE = '조직/권한관리'
export const ACTION_PAGE = '감사/작업 기록'
/** 작업 기록의 보안 탭 */
export const securityRecordsLink = pageLink(ACTION_PAGE, 'security')

const Failure = ({ error }: { error: string }) =>
  error && (
    <p role="alert" className="notice danger">
      {error}
    </p>
  )

const loadAccounts = async () => {
  const [accounts, teams, positions, login] = await Promise.all([consoleApi.accounts(), consoleApi.teams(), consoleApi.positions(), consoleApi.loginSettings()])
  return { accounts, teams, positions, hasPasswords: login.is_password_on, needsEmail: login.issuer !== null && login.match_by === 'email' }
}
type Work = 'move' | 'password'

/** 챗봇과 콘솔에 로그인하는 계정. 콘솔 역할은 권한관리에서 정한다 */
export function AccountPage({ myNo }: { myNo: string }) {
  const loaded = useLoad(loadAccounts)
  const { data } = loaded
  const [open, setOpen] = useState<{ work: Work; account: Account } | null>(null)
  const [suspending, setSuspending] = useState<Account | null>(null)
  const [isNewOpen, setIsNewOpen] = useState(false)
  const [isRosterOpen, setIsRosterOpen] = useState(false)
  const [isPositionsOpen, setIsPositionsOpen] = useState(false)
  const { isSending, error, send } = useSend()
  const accounts = data?.accounts ?? []
  const people = usePeopleFilter(accounts, data?.teams ?? [], data?.positions ?? [])
  const { shown } = people
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          계정 <span className="muted">{data?.accounts.length}</span>
        </h2>
        <span className="account-buttons">
          <button disabled={!data} onClick={() => setIsPositionsOpen(true)}>
            직위 관리
          </button>
          <button disabled={!data} onClick={() => setIsRosterOpen(true)}>
            <Upload size={16} aria-hidden /> 명단 올리기
          </button>
          <button className="primary" disabled={!data} onClick={() => setIsNewOpen(true)}>
            <Plus size={16} aria-hidden /> 계정 등록
          </button>
        </span>
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      <Failure error={error} />
      {accounts.length > 0 && (
        <div className="filters account-filters">
          {people.filters()}
          <span className="small muted" role="status">
            {shown.length}명
          </span>
          {people.isFiltered && (
            <button className="link small" onClick={people.clear}>
              조건 지우기
            </button>
          )}
        </div>
      )}
      {accounts.length > 0 && shown.length === 0 && <p className="muted home-empty">조건에 맞는 직원 없음.</p>}
      {data && shown.length > 0 && (
        <table className="usage-table">
          <thead>
            <tr className="small muted">
              <th>이름</th>
              <th>팀</th>
              <th>직위</th>
              <th>콘솔 역할</th>
              <th>상태</th>
              <th aria-label="관리" />
            </tr>
          </thead>
          <tbody>
            {shown.map((account) => (
              <tr key={account.id}>
                <th scope="row">
                  {account.name}
                  <span className="small muted policy-note">{account.employee_no}
                    {account.login_id && account.login_id !== account.employee_no && ` · 아이디 ${account.login_id}`}
                    {account.email && ` · ${account.email}`}
                    {data.needsEmail && !account.email && !account.is_company_linked && ' · 회사 이메일 없음'}
                  </span>
                </th>
                <td data-label="팀">{account.team ?? '-'}</td>
                <td data-label="직위">{account.position ?? '-'}</td>
                <td data-label="콘솔 역할">{account.role === 'employee' ? '-' : roleName(account.role)}</td>
                <td data-label="상태">
                  {account.is_active ? '사용 중' : <span className="muted">{account.left_at ? '퇴사' : '중지'}</span>}
                  {account.left_at && <span className="small muted policy-note">{dayLabel(account.left_at)} 처리</span>}
                  {account.suspended_through && <span className="small muted policy-note">{dayLabel(account.suspended_through)}까지</span>}
                </td>
                <td>
                  <span className="account-buttons">
                    {account.hr_synced_at ? (
                      <HrLock at={account.hr_synced_at} />
                    ) : (
                      <button aria-label={`${account.name} 정보 변경`} onClick={() => setOpen({ work: 'move', account })}>
                        정보 변경
                      </button>
                    )}
                    {account.is_company_linked && (
                      <button
                        disabled={isSending}
                        title="현재 로그인 종료"
                        aria-label={`${account.name} 회사 계정 연결 해제`}
                        onClick={() =>
                          void send(async () => {
                            await consoleApi.unlinkCompanyLogin(account.id)
                            loaded.retry()
                          })
                        }
                      >
                        회사 계정 연결 해제
                      </button>
                    )}
                    {(data.hasPasswords || account.role === 'admin') && (
                      <button aria-label={`${account.name} 비밀번호 ${account.login_id ? '재설정' : '발급'}`} onClick={() => setOpen({ work: 'password', account })}>
                        비밀번호 {account.login_id ? '재설정' : '발급'}
                      </button>
                    )}
                    {!account.is_active && !account.left_at && (
                      <button disabled={isSending} aria-label={`${account.name} 계정 중지 기간 변경`} onClick={() => setSuspending(account)}>
                        기간 변경
                      </button>
                    )}
                    <button
                      disabled={isSending || account.employee_no === myNo}
                      title={account.employee_no === myNo ? '본인 계정은 중지 불가' : undefined}
                      aria-label={`${account.name} 계정 ${account.is_active ? '중지' : '중지 해제'}`}
                      onClick={() => {
                        if (account.is_active) return setSuspending(account)
                        void send(async () => {
                          await consoleApi.changeAccount(account.id, { is_active: true })
                          loaded.retry()
                        })
                      }}
                    >
                      {account.is_active ? '계정 중지' : '중지 해제'}
                    </button>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {suspending && (
        <SuspendDialog
          account={suspending}
          onClose={() => {
            setSuspending(null)
            loaded.retry()
          }}
        />
      )}
      {isRosterOpen && data && (
        <RosterDialog
          hasPasswords={data.hasPasswords}
          onClose={() => {
            setIsRosterOpen(false)
            loaded.retry()
          }}
        />
      )}
      {isPositionsOpen && data && (
        <PositionsDialog
          positions={data.positions}
          accounts={accounts}
          onChange={loaded.retry}
          onClose={() => setIsPositionsOpen(false)}
        />
      )}
      {isNewOpen && data && (
        <NewAccountsDialog
          teams={data.teams}
          positions={data.positions}
          onClose={() => {
            setIsNewOpen(false)
            loaded.retry()
          }}
        />
      )}
      {open && data && (
        <AccountDialog
          {...open}
          isOwn={open.account.employee_no === myNo}
          teams={data.teams}
          positions={data.positions}
          onClose={() => {
            setOpen(null)
            loaded.retry()
          }}
        />
      )}
    </section>
  )
}

/** 마지막 날이 지나면 저절로 풀린다. 사유는 인사 정보라서 받지 않는다 */
function SuspendDialog({ account, onClose }: { account: Account; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { through, fields } = useSuspendPeriod(account)
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      await consoleApi.changeAccount(account.id, { is_active: false, suspended_through: through })
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="suspend-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="suspend-title">
          {account.name} {account.is_active ? '계정 중지' : '계정 중지 기간 변경'}
        </h2>
        {fields}
        <Failure error={error} />
        <div className="actions">
          <button type="button" disabled={isSending} onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary reject" disabled={isSending}>
            {account.is_active ? '계정 중지' : '저장'}
          </button>
        </div>
      </form>
    </dialog>
  )
}

/** 비밀번호는 서버가 만들어 한 번만 보여준다 */
function AccountDialog({ work, account, teams, positions, isOwn, onClose }: { work: Work; account: Account; teams: Team[]; positions: Position[]; isOwn: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [email, setEmail] = useState(account.email ?? '')
  const { name } = account
  const [place, setPlace] = useState<Place>({ team_id: account.team_id, position_id: account.position_id })
  const [made, setMade] = useState<Made>()
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const close = () => dialog.current?.close()
  function save(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      if (work === 'password') setMade(await consoleApi.resetPassword(account.id))
      else {
        await consoleApi.changeAccount(account.id, { ...(isOwn ? {} : place), email: email.trim() || null })
        close()
      }
    })
  }
  const making = account.login_id ? '재설정' : '발급'
  const title = { move: `${name} 정보 변경`, password: account.login_id ? `${name} 비밀번호 재설정` : `${name} 비밀번호 발급` }[work]
  const losesRole = hasScope(account.role) && place.team_id !== account.team_id
  return (
    <dialog ref={dialog} onClose={onClose} onKeyDown={(event) => (made || isSending) && event.key === 'Escape' && event.preventDefault()} aria-labelledby={made ? 'accounts-title' : 'account-title'}>
      {made ? (
        <Passwords title={title.replace(/(재설정|발급)$/, '$1 완료')} made={[made]} onClose={close} />
      ) : (
        <form onSubmit={save} onChange={() => setError('')}>
          <h2 id="account-title">{title}</h2>
          {work === 'password' && <p className="muted">{account.login_id && '기존 비밀번호 사용 불가. '}현재 로그인 모두 종료.</p>}
          {work !== 'password' && (
            <>
              <label>
                회사 이메일
                <input type="email" value={email} maxLength={200} autoComplete="off" onChange={(event) => setEmail(event.target.value)} />
              </label>
              {!isOwn && (
                <>
                  <PlaceSelect label="팀" items={teams} value={place.team_id} onChange={(team_id) => setPlace({ ...place, team_id })} />
                  <PlaceSelect label="직위" items={positions} value={place.position_id} onChange={(position_id) => setPlace({ ...place, position_id })} />
                </>
              )}
              {losesRole && <p className="notice warn">팀 변경 시 콘솔 역할({roleName(account.role)}) 해제.</p>}
            </>
          )}
          <Failure error={error} />
          <div className="actions">
            <button type="button" disabled={isSending} onClick={close}>
              취소
            </button>
            <button type="submit" className="primary" disabled={isSending}>
              {{ move: '저장', password: making }[work]}
            </button>
          </div>
        </form>
      )}
    </dialog>
  )
}

const PlaceSelect = ({ label, items, value, onChange }: { label: string; items: { id: number; name: string }[]; value: number | null; onChange: (id: number | null) => void }) => (
  <label>
    {label}
    <select value={value ?? ''} onChange={(event) => onChange(event.target.value ? Number(event.target.value) : null)}>
      <option value="">없음</option>
      {items.map(({ id, name }) => (
        <option key={id} value={id}>
          {name}
        </option>
      ))}
    </select>
  </label>
)

/** 직위는 정보일 뿐이고 콘솔 역할과 상관없다. 직원이 있는 직위는 지울 수 없다 */
function PositionsDialog({ positions, accounts, onChange, onClose }: { positions: Position[]; accounts: Account[]; onChange: () => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function add(event: FormEvent) {
    event.preventDefault()
    if (!name.trim()) return setError('직위 이름 입력 필요.')
    void send(async () => {
      await consoleApi.createPosition(name.trim())
      setName('')
      onChange()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="positions-title">
      <form onSubmit={add} onChange={() => setError('')}>
        <h2 id="positions-title">직위 관리</h2>
        <ul className="rows roster-rows">
          {positions.map((position) => {
            const count = accounts.filter((account) => account.position_id === position.id).length
            return (
              <li key={position.id} className="row provider-row">
                <span>
                  <b>{position.name}</b> <span className="small muted">{count}명</span>
                </span>
                <button
                  type="button"
                  disabled={isSending || count > 0}
                  title={count > 0 ? '직원이 있는 직위는 삭제 불가' : undefined}
                  aria-label={`${position.name} 직위 삭제`}
                  onClick={() =>
                    void send(async () => {
                      await consoleApi.deletePosition(position.id)
                      onChange()
                    })
                  }
                >
                  삭제
                </button>
              </li>
            )
          })}
        </ul>
        <label>
          새 직위
          <input value={name} maxLength={100} placeholder="예: 파트장" onChange={(event) => setName(event.target.value)} />
        </label>
        <Failure error={error} />
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            닫기
          </button>
          <button type="submit" className="primary" disabled={isSending}>
            추가
          </button>
        </div>
      </form>
    </dialog>
  )
}

const resultOf = ({ status_code, failure }: AdminAction) => (status_code === null ? '확인 불가' : failure ? '실패' : '완료')
/** 예: 김지훈 직원 */
const ActionTarget = ({ action }: { action: AdminAction }) => (
  <>
    {action.target} <span className="small muted">{action.target_kind}</span>
  </>
)
const ACTION_COLUMNS: Column<AdminAction>[] = [
  { name: '작업자', value: (a) => a.name, show: (a) => a.name },
  { name: '작업', value: (a) => a.label, show: (a) => <b>{a.label}</b> },
  { name: '대상', value: (a) => a.target, show: (a) => (a.target ? <ActionTarget action={a} /> : <span className="muted">-</span>) },
  { name: '내용', value: (a) => a.summary || null, show: (a) => a.summary || <span className="muted">-</span> },
  {
    name: '결과',
    value: resultOf,
    show: (a) => (
      <>
        <span className={a.failure ? 'over' : undefined}>{resultOf(a)}</span>
        {a.failure && <span className="small muted policy-note">{a.failure}</span>}
      </>
    ),
  },
  { name: '시각', value: (a) => a.id, show: (a) => timeLabel(a.created_at) },
]

/** 고른 탭은 주소에 남아서, 보안총괄에서 바로 열거나 새로고침해도 그대로다 */
export function ActionPage({ isSecurity }: { isSecurity: boolean }) {
  // 보안 관리자는 보안 기록만 본다
  if (!can('action.view')) return <SecurityRecords />
  return (
    <>
      <div className="tabs action-tabs" role="group" aria-label="기록 종류">
        <button aria-pressed={!isSecurity} onClick={() => (location.hash = pageLink(ACTION_PAGE))}>
          전체
        </button>
        <button aria-pressed={isSecurity} onClick={() => (location.hash = securityRecordsLink)}>
          보안
        </button>
      </div>
      {isSecurity ? <SecurityRecords /> : <Actions />}
    </>
  )
}

/** 누가 언제 어떤 설정을 바꿨는지. 고치거나 지울 수 없다 */
function Actions() {
  const loaded = useLoad(consoleApi.adminActions)
  const [open, setOpen] = useState<AdminAction | null>(null)
  const [query, setQuery] = useState('')
  const [{ start, end }, setDays] = useState({ start: '', end: '' }) // 비어 있으면 그쪽으로는 끝이 없다
  const { data } = loaded
  const isFiltered = query.trim() !== '' || start !== '' || end !== ''
  const words = query.trim().toLowerCase().split(/\s+/)
  const shown = data?.filter((a) => {
    const day = dayOf(a.created_at)
    if (day < start || (end && day > end)) return false
    const text = [a.label, a.target_kind, a.target, a.summary, a.name, a.employee_no, resultOf(a), a.failure].join(' ').toLowerCase()
    return words.every((word) => text.includes(word))
  })
  return (
    <section className="card">
      <div className="filters">
        <h2>
          작업 기록 <span className="muted">{shown && `${isFiltered ? '조회 결과' : '전체'} ${shown.length.toLocaleString('ko-KR')}건`}</span>
        </h2>
        <div className="action-filters">
          <div className="date-range" role="group" aria-label="날짜별 조회">
            <input type="date" aria-label="시작일" max={end || today()} value={start} onChange={(event) => setDays({ start: event.target.value, end })} />
            <span aria-hidden>~</span>
            <input type="date" aria-label="종료일" min={start} max={today()} value={end} onChange={(event) => setDays({ start, end: event.target.value })} />
          </div>
          <input type="search" className="action-search" aria-label="작업 기록 검색" placeholder="작업, 대상, 작업자 검색" value={query} onChange={(event) => setQuery(event.target.value)} />
          <button disabled={!isFiltered} onClick={() => (setQuery(''), setDays({ start: '', end: '' }))}>
            초기화
          </button>
        </div>
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {shown && (
        <div className="action-list">
          {shown.length > 0 ? (
            <SortTable key={`${query}|${start}|${end}`} rows={shown} columns={ACTION_COLUMNS} first="시각" pageSize={50} keyOf={(a) => String(a.id)} onPick={setOpen} />
          ) : (
            <p className="muted home-empty">기록 없음</p>
          )}
        </div>
      )}
      {open && <ActionDetail action={open} onClose={() => setOpen(null)} />}
    </section>
  )
}

/** 감사할 때 확인할 수 있게 서버에 남은 주소와 보낸 내용도 그대로 보여준다 */
function ActionDetail({ action, onClose }: { action: AdminAction; onClose: () => void }) {
  const { method, path, status_code, details, failure } = action
  const facts: [string, string][] = [
    ['결과', failure ? `실패 · ${failure}` : resultOf(action)],
    ['작업자', [action.name, action.employee_no].filter(Boolean).join(' ')],
    ['시각', exactTime(action.created_at)],
    ...action.facts,
  ]
  return (
    <Frame title={action.label} note={[action.target_kind, action.target].filter(Boolean).join(' ') || '대상 기록 없음'} onClose={onClose}>
      <dl className="connect-facts action-facts">
        {facts.map(([name, value], n) => (
          <Fragment key={n}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </Fragment>
        ))}
      </dl>
      <h3>원본 기록</h3>
      <pre className="action-raw" tabIndex={0}>
        {`${action.action}\n${method} ${path}\n응답 번호 ${status_code ?? '없음'}`}
        {details !== null && `\n${JSON.stringify(details, null, 2)}`}
      </pre>
    </Frame>
  )
}
