import { ChevronRight, ClipboardPaste, Copy, Eye, EyeOff } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { ACCOUNT_PAGE } from './AccountPage'
import { type Connection, consoleApi, type LoginSettings, type MatchBy } from './consoleApi'
import { timeLabel } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { loginTest } from './login'
import { pageLink } from './menu'

export const LOGIN_SETTINGS_PAGE = '보안/로그인 관리'
const ACCOUNT_PAGE_NAME = ACCOUNT_PAGE.split('/').at(-1) // 화면 이름이나 메뉴 위치가 바뀌면 링크도 따라 바뀐다

/** 로그인 방식을 켜고 끄고, 회사 로그인(SSO)을 연결한다. 전체 관리자만 쓴다 */
export function LoginSettingsPage() {
  const loaded = useLoad(() => consoleApi.loginSettings())
  const [changed, setChanged] = useState<LoginSettings | null>(null)
  const [saves, setSaves] = useState(0)
  const settings = changed ?? loaded.data
  if (!settings) return <Waiting {...loaded} />
  return (
    <>
      <Methods settings={settings} onChange={setChanged} />
      {/* 저장하면 저장된 값으로 칸을 다시 채운다 */}
      <CompanyConnection
        key={saves}
        settings={settings}
        isFirst={changed === null}
        onChange={(after) => {
          setChanged(after)
          setSaves(saves + 1)
        }}
      />
      <Addresses settings={settings} />
    </>
  )
}

type PartProps = { settings: LoginSettings; onChange: (settings: LoginSettings) => void }

const Failure = ({ error }: { error: string }) =>
  error && (
    <p role="alert" className="notice danger">
      {error}
    </p>
  )

/** 직원은 회사 계정으로 들어온다. 회사 로그인이 없는 회사만 직원 비밀번호를 켠다 */
function Methods({ settings, onChange }: PartProps) {
  const [isAsking, setIsAsking] = useState(false)
  const { isSending, error, send } = useSend()
  const change = (isPasswordOn: boolean, isCompanyOn: boolean) =>
    void send(async () => {
      onChange(await consoleApi.setLoginMethods(isPasswordOn, isCompanyOn))
      setIsAsking(false)
    })
  const { is_password_on, is_company_on, password_count } = settings
  return (
    <section className="card login-methods">
      <h2>직원 로그인 방식</h2>
      <ul className="rows">
        <li className="row provider-row">
          <label className="check">
            <input type="checkbox" checked={is_company_on} disabled={isSending || (!is_company_on && !settings.tested_at)} onChange={() => change(is_password_on, !is_company_on)} />
            <span>
              <b>회사 계정 (SSO)</b>
              {!settings.tested_at && <span className="small muted policy-note">연결 시험 통과 후 사용 가능</span>}
            </span>
          </label>
        </li>
        <li className="row provider-row">
          <label className="check">
            <input type="checkbox" checked={is_password_on} disabled={isSending} onChange={() => setIsAsking(true)} />
            <span>
              <b>직원 아이디와 비밀번호</b>
            </span>
          </label>
          {is_password_on && (
            <a className="side-link" href={pageLink(ACCOUNT_PAGE)}>
              비밀번호 재설정
            </a>
          )}
        </li>
        <li>
          <a className="row" href={pageLink(ACCOUNT_PAGE)}>
            <span>
              <b>직원 계정 관리</b>
            </span>
            <ChevronRight size={16} aria-hidden />
          </a>
        </li>
      </ul>
      {!is_password_on && !is_company_on && <p className="notice warn">현재 직원 로그인 불가. 회사 계정 연결 필요.</p>}
      {!isAsking && <Failure error={error} />}
      {isAsking && (
        <Ask
          title={is_password_on ? '직원 비밀번호 로그인 사용 중지' : '직원 비밀번호 로그인 사용'}
          isDanger={is_password_on}
          isSending={isSending}
          error={error}
          onYes={() => change(!is_password_on, is_company_on)}
          onClose={() => setIsAsking(false)}
        >
          {is_password_on ? (
            <>
              <p>직원 {password_count}명의 비밀번호 삭제. 복구 불가.</p>
              {!is_company_on && <p className="notice warn">중지 시 직원 로그인 불가.</p>}
            </>
          ) : (
            <p>직원 비밀번호를 프리즘 DB에 보관. {ACCOUNT_PAGE_NAME}에서 직원별 발급 필요.</p>
          )}
        </Ask>
      )}
    </section>
  )
}

type AskProps = { title: string; isDanger: boolean; isSending: boolean; error: string; onYes: () => void; onClose: () => void; children: ReactNode }

function Ask({ title, isDanger, isSending, error, onYes, onClose, children }: AskProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="ask-title">
      <div className="dialog-body">
        <h2 id="ask-title">{title}</h2>
        {children}
        <Failure error={error} />
        <div className="actions">
          <button type="button" disabled={isSending} onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="button" className={isDanger ? 'danger' : 'primary'} disabled={isSending} onClick={onYes}>
            {isDanger ? '삭제 후 중지' : '사용'}
          </button>
        </div>
      </div>
    </dialog>
  )
}

/** 저장하기 전에는 붙여 넣은 값을 볼 수 있다. 저장한 값은 서버가 보내지 않으므로 볼 수 없다 */
function SecretInput({ value, isFocused, onChange, onError }: { value: string; isFocused: boolean; onChange: (value: string) => void; onError: (error: string) => void }) {
  const [isShown, setIsShown] = useState(false)
  async function paste() {
    try {
      onChange((await navigator.clipboard.readText()).trim())
      onError('')
    } catch {
      onError('브라우저에서 붙여넣기 차단. 입력란에서 Ctrl+V 사용.')
    }
  }
  return (
    <div className="login-secret">
      <label htmlFor="client-secret">클라이언트 시크릿 (Client Secret)</label>
      <div>
        <input id="client-secret" autoFocus={isFocused} type={isShown ? 'text' : 'password'} value={value} maxLength={1000} autoComplete="new-password" autoCapitalize="none" spellCheck={false} onChange={(event) => onChange(event.target.value)} />
        <button type="button" onClick={() => void paste()}>
          <ClipboardPaste size={16} aria-hidden /> 붙여넣기
        </button>
        <button type="button" aria-pressed={isShown} onClick={() => setIsShown(!isShown)}>
          {isShown ? <EyeOff size={16} aria-hidden /> : <Eye size={16} aria-hidden />} {isShown ? '숨기기' : '보기'}
        </button>
      </div>
      {value && <span className="small muted">{`${value.trim().length}자 입력됨`}</span>}
    </div>
  )
}

/** isFirst는 화면을 연 뒤 아직 바꾼 것이 없다는 뜻이다. 바꾸면 돌아온 시험의 결과는 옛것이다 */
function CompanyConnection({ settings, isFirst, onChange }: PartProps & { isFirst: boolean }) {
  const [issuer, setIssuer] = useState(settings.issuer ?? '')
  const [clientId, setClientId] = useState(settings.client_id ?? '')
  const [secret, setSecret] = useState('')
  const [isSecretOpen, setIsSecretOpen] = useState(!settings.has_secret)
  const [matchBy, setMatchBy] = useState<MatchBy>(settings.issuer ? settings.match_by : 'employee_no') // 처음에는 이메일을 모으지 않아도 되는 사번을 권한다
  const [claim, setClaim] = useState(settings.employee_no_claim)
  const { isSending, error, setError, send } = useSend()
  const isChanged = issuer.trim() !== (settings.issuer ?? '') || clientId.trim() !== (settings.client_id ?? '') || (isSecretOpen && (secret !== '' || settings.has_secret)) || matchBy !== settings.match_by || claim.trim() !== settings.employee_no_claim
  function save(event: FormEvent) {
    event.preventDefault()
    if (!issuer.trim() || !clientId.trim() || !claim.trim()) return setError('필수 항목 입력 필요.')
    const connection: Connection = { issuer: issuer.trim(), client_id: clientId.trim(), match_by: matchBy, employee_no_claim: claim.trim() }
    if (isSecretOpen) connection.client_secret = secret.trim()
    void send(async () => onChange(await consoleApi.setConnection(connection)))
  }
  const test = () => void send(async () => location.assign((await consoleApi.startLoginTest()).url))
  return (
    <section className="card login-company">
      <h2>회사 로그인 연결</h2>
      <form className="login-connection" onSubmit={save} onChange={() => setError('')}>
        <label>
          로그인 서버 주소 (Issuer)
          <input value={issuer} maxLength={500} placeholder="https://login.company.com" autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => setIssuer(event.target.value)} />
        </label>
        <label>
          클라이언트 ID (Client ID)
          <input value={clientId} maxLength={500} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => setClientId(event.target.value)} />
        </label>
        {isSecretOpen ? (
          <SecretInput value={secret} isFocused={settings.has_secret} onChange={setSecret} onError={setError} />
        ) : (
          <div className="row">
            <span>
              클라이언트 시크릿 (Client Secret) <span className="muted">저장됨</span>
            </span>
            <button type="button" onClick={() => setIsSecretOpen(true)}>
              변경
            </button>
          </div>
        )}
        <label>
          직원 확인 기준
          <select value={matchBy} onChange={(event) => setMatchBy(event.target.value as MatchBy)}>
            <option value="employee_no">사번 또는 사내 아이디</option>
            <option value="email">회사 이메일</option>
          </select>
        </label>
        {matchBy === 'employee_no' && (
          <label>
            사번 항목 이름 (Claim)
            <input value={claim} maxLength={500} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => setClaim(event.target.value)} />
          </label>
        )}
        {isChanged && settings.is_company_on && <p className="notice warn">저장 시 회사 로그인 중지. 연결 시험 재실행 필요.</p>}
        <Failure error={error} />
        {!isChanged && settings.issuer && <TestResult settings={settings} hasFailed={isFirst && loginTest?.isPassed === false} />}
        <div className="actions">
          <button type="button" disabled={isSending || isChanged || !settings.issuer} title={isChanged ? '저장 후 시험 가능' : undefined} onClick={test}>
            연결 시험
          </button>
          <button type="submit" className="primary" disabled={isSending || !isChanged}>
            저장
          </button>
        </div>
      </form>
    </section>
  )
}

function TestResult({ settings, hasFailed }: { settings: LoginSettings; hasFailed: boolean }) {
  if (hasFailed) {
    return (
      <p role="alert" className="notice danger">
        연결 시험 실패. {loginTest?.reason}
      </p>
    )
  }
  if (!settings.tested_at) return <p className="notice warn">연결 시험 필요.</p>
  return (
    <p role="status" className="notice login-passed">
      SSO {timeLabel(settings.tested_at).replace('오늘 ', '')} 연결완료.
    </p>
  )
}

function Addresses({ settings }: { settings: LoginSettings }) {
  return (
    <>
      <section className="card login-servers">
        <h2>로그인 서버에 등록할 주소 (Redirect URI)</h2>
        <ul className="rows">
          {settings.callback_urls.map((url) => (
            <Address key={url} label={url === settings.links.chat.replace(/start$/, 'callback') ? '챗봇 로그인용' : '콘솔 로그인용'} url={url} />
          ))}
        </ul>
      </section>
      <section className="card">
        <h2>회사 홈페이지용 링크</h2>
        <ul className="rows">
          <Address label="챗봇 열기" url={settings.links.chat} />
          <Address label="콘솔 열기" url={settings.links.console} />
        </ul>
      </section>
    </>
  )
}

function Address({ label, url }: { label: string; url: string }) {
  const [isCopied, setIsCopied] = useState(false)
  return (
    <li className="row provider-row">
      <span>
        <b>{label}</b>
        <span className="small muted policy-note login-address">{url}</span>
      </span>
      <button aria-label={`${label} 복사`} onClick={() => void navigator.clipboard.writeText(url).then(() => setIsCopied(true))}>
        <Copy size={16} aria-hidden /> {isCopied ? '복사 완료' : '복사'}
      </button>
    </li>
  )
}
