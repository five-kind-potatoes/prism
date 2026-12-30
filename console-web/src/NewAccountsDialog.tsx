import { Check, Copy, Plus, X } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { type Account, consoleApi, type Place, type Position, type Team } from './consoleApi'
import { useSend } from './KeyPage'

type Row = Place & { id: number; employee_no: string; name: string; email: string }
type Made = Account & { password: string | null }

const MAX_ROWS = 30 // 서버(app/accounts.py)와 같다
const emptyRow = (id: number): Row => ({ id, employee_no: '', name: '', email: '', team_id: null, position_id: null })
const isEmpty = (row: Row) => !row.employee_no.trim() && !row.name.trim() && !row.email.trim() && row.team_id === null && row.position_id === null

type Props = { teams: Team[]; positions: Position[]; onClose: () => void }

/** 한 줄에 한 명씩 적고 줄을 더해 한 번에 등록한다. 한 명이라도 등록할 수 없으면 아무도 등록하지 않는다 */
export function NewAccountsDialog({ teams, positions, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const nextId = useRef(1)
  const [rows, setRows] = useState([emptyRow(0)])
  const [made, setMade] = useState<Made[]>([])
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const close = () => dialog.current?.close()
  const change = (id: number, part: Partial<Row>) => {
    setRows(rows.map((row) => (row.id === id ? { ...row, ...part } : row)))
    setError('')
  }
  const filled = rows.filter((row) => !isEmpty(row))

  function save(event: FormEvent) {
    event.preventDefault()
    for (const [index, row] of rows.entries()) {
      if (isEmpty(row)) continue
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(row.employee_no.trim())) return setError(`${index + 1}번째 줄: 사번은 영문, 숫자, 점, 밑줄, 하이픈으로 입력해 주세요`)
      if (!row.name.trim()) return setError(`${index + 1}번째 줄: 이름을 입력해 주세요`)
    }
    if (filled.length === 0) return setError('등록할 직원을 적어 주세요')
    void send(async () => {
      const accounts = await consoleApi.createAccounts(
        filled.map(({ id: _, ...row }) => ({ ...row, employee_no: row.employee_no.trim(), name: row.name.trim(), email: row.email.trim() || null })),
      )
      if (accounts.some((account) => account.password)) setMade(accounts)
      else close()
    })
    // 서버가 알려주는 줄 번호가 화면과 같게 빈 줄을 지운다
    setRows(filled)
  }

  return (
    <dialog
      ref={dialog}
      className={made.length > 0 ? undefined : 'accounts-dialog'}
      onClose={onClose}
      onKeyDown={(event) => (made.length > 0 || isSending) && event.key === 'Escape' && event.preventDefault()}
      aria-labelledby="accounts-title"
    >
      {made.length > 0 ? (
        <Passwords made={made} onClose={close} />
      ) : (
        <form onSubmit={save}>
          <h2 id="accounts-title">계정 등록</h2>
          <p className="muted">한 줄에 한 명씩 적어 주세요. 사번은 요청 기록에 남는 이름이라 나중에 바꿀 수 없어요.</p>
          <ul className="account-rows">
            <li className="small muted account-names" aria-hidden>
              <span>사번 *</span>
              <span>이름 *</span>
              <span>회사 이메일</span>
              <span>팀</span>
              <span>직위</span>
            </li>
            {rows.map((row, index) => {
              const label = (name: string) => `${index + 1}번째 줄 ${name}`
              return (
                <li key={row.id}>
                  <input autoFocus aria-label={label('사번')} value={row.employee_no} maxLength={50} placeholder="예: emp-001" autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => change(row.id, { employee_no: event.target.value })} />
                  <input aria-label={label('이름')} value={row.name} maxLength={100} placeholder="이름" autoComplete="off" onChange={(event) => change(row.id, { name: event.target.value })} />
                  <input aria-label={label('회사 이메일')} type="email" value={row.email} maxLength={200} placeholder="회사 이메일 (선택)" autoComplete="off" onChange={(event) => change(row.id, { email: event.target.value })} />
                  <Choice label={label('팀')} empty="팀 없음" items={teams} value={row.team_id} onChange={(team_id) => change(row.id, { team_id })} />
                  <Choice label={label('직위')} empty="직위 없음" items={positions} value={row.position_id} onChange={(position_id) => change(row.id, { position_id })} />
                  <button type="button" className="icon" aria-label={label('지우기')} disabled={isSending || rows.length === 1} onClick={() => (setRows(rows.filter(({ id }) => id !== row.id)), setError(''))}>
                    <X size={16} aria-hidden />
                  </button>
                </li>
              )
            })}
          </ul>
          <button type="button" className="account-more" disabled={isSending || rows.length >= MAX_ROWS} onClick={() => setRows([...rows, emptyRow(nextId.current++)])}>
            <Plus size={16} aria-hidden /> 직원 추가
          </button>
          {rows.length >= MAX_ROWS && <p className="small muted">한 번에 {MAX_ROWS}명까지 등록할 수 있어요. 더 많으면 명단 올리기를 써 주세요.</p>}
          {error && (
            <p role="alert" className="notice danger">
              {error}
            </p>
          )}
          <div className="actions">
            <button type="button" disabled={isSending} onClick={close}>
              취소
            </button>
            <button type="submit" className="primary" disabled={isSending}>
              {filled.length > 1 ? `${filled.length}명 등록` : '등록'}
            </button>
          </div>
        </form>
      )}
    </dialog>
  )
}

type ChoiceProps = { label: string; empty: string; items: { id: number; name: string }[]; value: number | null; onChange: (id: number | null) => void }

const Choice = ({ label, empty, items, value, onChange }: ChoiceProps) => (
  <select aria-label={label} value={value ?? ''} onChange={(event) => onChange(event.target.value ? Number(event.target.value) : null)}>
    <option value="">{empty}</option>
    {items.map(({ id, name }) => (
      <option key={id} value={id}>
        {name}
      </option>
    ))}
  </select>
)

/** 비밀번호는 서버가 만들어 한 번만 보여준다 */
function Passwords({ made, onClose }: { made: Made[]; onClose: () => void }) {
  const [copied, setCopied] = useState<number | 'all' | 'failed'>()
  const copy = (text: string, which: number | 'all') => void navigator.clipboard.writeText(text).then(() => setCopied(which), () => setCopied('failed'))
  const icon = (which: number | 'all') => (copied === which ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />)
  return (
    <div className="roster-body">
      <h2 id="accounts-title">{made.length}명을 등록했어요</h2>
      <p className="notice warn">이 창을 닫으면 비밀번호를 다시 볼 수 없어요. 지금 복사해서 본인에게만 전해 주세요.</p>
      <ul className="rows roster-rows">
        {made.map((account) => (
          <li key={account.id} className="row provider-row">
            <span>
              <b>{account.name}</b> <span className="small muted">{account.login_id}</span>
              <span className="policy-note request-id">{account.password}</span>
            </span>
            <button aria-label={`${account.name} 비밀번호 복사`} onClick={() => copy(account.password ?? '', account.id)}>
              {icon(account.id)} {copied === account.id ? '복사했어요' : '복사'}
            </button>
          </li>
        ))}
      </ul>
      {copied === 'failed' && (
        <p role="alert" className="notice danger">
          복사하지 못했어요. 글자를 직접 선택해서 복사해 주세요.
        </p>
      )}
      <div className="actions">
        <button autoFocus onClick={() => copy(made.map((account) => [account.name, account.login_id, account.password].join('\t')).join('\n'), 'all')}>
          {icon('all')} {copied === 'all' ? '복사했어요' : '모두 복사'}
        </button>
        <button className="primary" onClick={onClose}>
          닫기
        </button>
      </div>
    </div>
  )
}
