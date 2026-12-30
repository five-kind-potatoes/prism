import { ChevronRight, ClipboardPaste, Copy, Eye, EyeOff } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { ACCOUNT_PAGE } from './AccountPage'
import { type Connection, consoleApi, type LoginSettings, type MatchBy } from './consoleApi'
import { timeLabel } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { loginTest } from './login'
import { pageLink } from './menu'

export const LOGIN_SETTINGS_PAGE = '설정/로그인 설정'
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
      <p className="muted">전체 관리자는 여기서 무엇을 끄든 아이디와 비밀번호로 콘솔에 들어올 수 있어요.</p>
      <ul className="rows">
        <li className="row provider-row">
          <label className="check">
            <input type="checkbox" checked={is_company_on} disabled={isSending || (!is_company_on && !settings.tested_at)} onChange={() => change(is_password_on, !is_company_on)} />
            <span>
              <b>회사 계정 (SSO)</b>
              <span className="small muted policy-note">{settings.tested_at ? '회사에 로그인한 직원은 프리즘에서 다시 로그인하지 않아요.' : '아래에서 연결하고 시험을 통과하면 켤 수 있어요.'}</span>
            </span>
          </label>
        </li>
        <li className="row provider-row">
          <label className="check">
            <input type="checkbox" checked={is_password_on} disabled={isSending} onChange={() => setIsAsking(true)} />
            <span>
              <b>직원 아이디와 비밀번호</b>
              <span className="small muted policy-note">회사 로그인이 없는 회사만 켜 주세요. 켜면 직원 비밀번호를 프리즘이 보관해요.</span>
            </span>
          </label>
        </li>
        <li>
          <a className="row" href={pageLink(ACCOUNT_PAGE)}>
            <span>
              <b>{ACCOUNT_PAGE_NAME}로 가기</b>
              <span className="small muted policy-note">로그인할 직원을 등록하고 사번, 회사 이메일, 비밀번호를 관리해요.</span>
            </span>
            <ChevronRight size={16} aria-hidden />
          </a>
        </li>
      </ul>
      {!is_password_on && !is_company_on && <p className="notice warn">지금은 직원이 새로 로그인할 수 없어요. 회사 계정을 연결해 주세요.</p>}
      {!isAsking && <Failure error={error} />}
      {isAsking && (
        <Ask
          title={is_password_on ? '직원 비밀번호 로그인을 끌까요?' : '직원 비밀번호 로그인을 켤까요?'}
          isDanger={is_password_on}
          isSending={isSending}
          error={error}
          onYes={() => change(!is_password_on, is_company_on)}
          onClose={() => setIsAsking(false)}
        >
          {is_password_on ? (
            <>
              <p>직원 {password_count}명의 비밀번호가 지워지고 되돌릴 수 없어요. 다시 켜면 직원마다 새로 만들어 줘야 해요.</p>
              {!is_company_on && <p className="notice warn">회사 계정이 꺼져 있어서, 끄면 직원이 새로 로그인할 수 없어요.</p>}
            </>
          ) : (
            <p>직원 비밀번호를 프리즘이 보관하게 돼서, 지킬 책임도 함께 생겨요. 켠 다음 {ACCOUNT_PAGE_NAME}에서 직원마다 비밀번호를 만들어 주세요.</p>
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
      <h2 id="ask-title">{title}</h2>
      {children}
      <Failure error={error} />
      <div className="actions">
        <button type="button" disabled={isSending} onClick={() => dialog.current?.close()}>
          취소
        </button>
        <button type="button" className={isDanger ? 'danger' : 'primary'} disabled={isSending} onClick={onYes}>
          {isDanger ? '지우고 끄기' : '켜기'}
        </button>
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
      onError('브라우저가 붙여넣기를 막았어요. 칸을 누르고 Ctrl+V로 붙여 넣어 주세요.')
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
      <span className="small muted">{value ? `${value.trim().length}글자를 넣었어요. ` : ''}암호화해서 저장하고, 저장한 뒤에는 다시 보여주지 않아요. 회사에서 시크릿을 주지 않았으면 비워 두세요.</span>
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
    if (!issuer.trim() || !clientId.trim() || !claim.trim()) return setError('비어 있는 칸을 채워 주세요')
    const connection: Connection = { issuer: issuer.trim(), client_id: clientId.trim(), match_by: matchBy, employee_no_claim: claim.trim() }
    if (isSecretOpen) connection.client_secret = secret.trim()
    void send(async () => onChange(await consoleApi.setConnection(connection)))
  }
  const test = () => void send(async () => location.assign((await consoleApi.startLoginTest()).url))
  return (
    <section className="card login-company">
      <h2>회사 로그인 연결</h2>
      <p className="muted">회사 로그인 담당자에게 받은 값을 적어 주세요. OIDC를 쓰는 회사 로그인이면 연결할 수 있어요.</p>
      <form className="login-connection" onSubmit={save} onChange={() => setError('')}>
        <label>
          로그인 서버 주소 (Issuer)
          <input value={issuer} maxLength={500} placeholder="https://login.company.com" autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => setIssuer(event.target.value)} />
          <span className="small muted">회사 홈페이지가 아니라, 직원이 맞는지 확인해 주는 서버의 주소예요.</span>
        </label>
        <label>
          클라이언트 ID (Client ID)
          <input value={clientId} maxLength={500} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => setClientId(event.target.value)} />
          <span className="small muted">회사가 로그인 서버에 프리즘을 등록하면 나오는 값이에요.</span>
        </label>
        {isSecretOpen ? (
          <SecretInput value={secret} isFocused={settings.has_secret} onChange={setSecret} onError={setError} />
        ) : (
          <div className="row">
            <span>
              클라이언트 시크릿 (Client Secret) <span className="muted">저장돼 있어요</span>
            </span>
            <button type="button" onClick={() => setIsSecretOpen(true)}>
              새로 입력
            </button>
          </div>
        )}
        <label>
          직원을 찾는 방법
          <select value={matchBy} onChange={(event) => setMatchBy(event.target.value as MatchBy)}>
            <option value="employee_no">사번이나 사내 아이디</option>
            <option value="email">회사 이메일</option>
          </select>
          <span className="small muted">
            {matchBy === 'email' ? `${ACCOUNT_PAGE_NAME}에 적은 회사 이메일과 같은 직원으로 로그인해요.` : `${ACCOUNT_PAGE_NAME}의 사번과 같은 직원으로 로그인해요. 이메일은 적지 않아도 돼요.`} 등록하지 않은 사람은 들어올 수 없어요.
          </span>
        </label>
        {matchBy === 'employee_no' && (
          <label>
            사번이 들어 있는 항목 이름
            <input value={claim} maxLength={500} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => setClaim(event.target.value)} />
            <span className="small muted">회사가 사번을 어떤 이름으로 보내는지 담당자에게 물어보세요.</span>
          </label>
        )}
        {isChanged && settings.is_company_on && <p className="notice warn">저장하면 회사 로그인이 꺼져요. 다시 시험해서 켤 때까지 직원이 새로 로그인할 수 없어요.</p>}
        <Failure error={error} />
        {!isChanged && settings.issuer && <TestResult settings={settings} hasFailed={isFirst && loginTest?.isPassed === false} />}
        <div className="actions">
          <button type="button" disabled={isSending || isChanged || !settings.issuer} title={isChanged ? '먼저 저장해 주세요' : undefined} onClick={test}>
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
        연결 시험에 실패했어요. {loginTest?.reason}
      </p>
    )
  }
  if (!settings.tested_at) return <p className="notice warn">아직 시험하지 않았어요. 연결 시험을 누르면 회사 로그인 화면으로 갔다가 돌아와요.</p>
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
        <h2>로그인 서버에 등록할 주소</h2>
        <p className="muted">로그인을 마친 직원을 프리즘으로 돌려보낼 주소예요. 두 개 모두 로그인 서버의 Redirect URI(Callback URL) 칸에 등록해 주세요.</p>
        <ul className="rows">
          {settings.callback_urls.map((url) => (
            <Address key={url} label={url === settings.links.chat.replace(/start$/, 'callback') ? '챗봇 로그인용' : '콘솔 로그인용'} url={url} />
          ))}
        </ul>
      </section>
      <section className="card">
        <h2>회사 홈페이지에 붙일 링크</h2>
        <p className="muted">직원이 누르면 회사 계정으로 바로 로그인돼요.</p>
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
        <Copy size={16} aria-hidden /> {isCopied ? '복사했어요' : '복사'}
      </button>
    </li>
  )
}
