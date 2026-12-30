import { ClipboardPaste, Copy, Eye, EyeOff } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { type Connection, consoleApi, type LoginSettings, type MatchBy } from './consoleApi'
import { timeLabel } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { loginTest } from './login'
import { pageLink } from './menu'

export const LOGIN_SETTINGS_PAGE = '설정/로그인 설정'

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

function Methods({ settings, onChange }: PartProps) {
  const { isSending, error, send } = useSend()
  const change = (isPasswordOn: boolean, isCompanyOn: boolean) => void send(async () => onChange(await consoleApi.setLoginMethods(isPasswordOn, isCompanyOn)))
  const { is_password_on, is_company_on } = settings
  return (
    <section className="card login-methods">
      <h2>로그인 방식</h2>
      <ul className="rows">
        <li className="row provider-row">
          <label className="check">
            <input type="checkbox" checked={is_password_on} disabled={isSending || (is_password_on && !is_company_on)} onChange={() => change(!is_password_on, is_company_on)} />
            <span>
              <b>아이디와 비밀번호</b>
              <span className="small muted policy-note">
                {is_company_on ? '꺼도 전체 관리자는 비밀번호로 들어올 수 있어요. 회사 로그인이 고장 났을 때 고치기 위해서예요.' : '방식이 하나는 켜져 있어야 해서 지금은 끌 수 없어요.'}
              </span>
            </span>
          </label>
        </li>
        <li className="row provider-row">
          <label className="check">
            <input type="checkbox" checked={is_company_on} disabled={isSending || (!is_company_on && !settings.tested_at) || (is_company_on && !is_password_on)} onChange={() => change(is_password_on, !is_company_on)} />
            <span>
              <b>회사 계정 (SSO)</b>
              <span className="small muted policy-note">{settings.tested_at ? '회사에 로그인한 직원은 프리즘에서 다시 로그인하지 않아요.' : '아래에서 연결하고 시험을 통과하면 켤 수 있어요.'}</span>
            </span>
          </label>
        </li>
      </ul>
      <Failure error={error} />
    </section>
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
  const [matchBy, setMatchBy] = useState<MatchBy>(settings.match_by)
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
            <option value="email">회사 이메일</option>
            <option value="employee_no">사번</option>
          </select>
          <span className="small muted">
            {matchBy === 'email' ? '사용자관리에 적은 회사 이메일과 같은 직원으로 로그인해요.' : '사용자관리의 사번과 같은 직원으로 로그인해요.'} 등록하지 않은 사람은 들어올 수 없어요.
          </span>
        </label>
        {matchBy === 'employee_no' && (
          <label>
            사번이 들어 있는 항목 이름
            <input value={claim} maxLength={500} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => setClaim(event.target.value)} />
            <span className="small muted">회사가 사번을 어떤 이름으로 보내는지 담당자에게 물어보세요.</span>
          </label>
        )}
        {isChanged && settings.is_company_on && <p className="notice warn">저장하면 회사 로그인이 꺼지고 비밀번호 로그인이 켜져요. 다시 시험한 뒤 켜 주세요.</p>}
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
    <>
      <p role="status" className="notice login-passed">
        <span>
          <b>회사 로그인과 잘 연결됐어요.</b> {timeLabel(settings.tested_at)}에 시험을 통과했어요.
          {settings.test_name && ` 시험에 쓴 계정(${settings.test_value})은 ${settings.test_name} 님으로 로그인돼요.`}
        </span>
      </p>
      {!settings.test_name && (
        <p className="notice warn">
          <span>
            시험에 쓴 계정({settings.test_value})으로 로그인하려면 <a href={pageLink('조직/사용자관리')}>사용자관리</a>에서{' '}
            {settings.match_by === 'email' ? '그 직원의 회사 이메일에 이 값을 적어 주세요.' : '이 사번으로 직원을 등록해 주세요.'}
          </span>
        </p>
      )}
    </>
  )
}

function Addresses({ settings }: { settings: LoginSettings }) {
  return (
    <section className="card">
      <h2>회사에 알려 줄 주소</h2>
      <p className="muted">돌아올 주소 두 개를 회사 로그인에 등록하고, 바로가기 링크를 회사 홈페이지에 붙이면 돼요.</p>
      <ul className="rows">
        {settings.callback_urls.map((url) => (
          <Address key={url} label="돌아올 주소 (Redirect URI)" url={url} />
        ))}
        <Address label="챗봇 바로가기 링크" url={settings.links.chat} />
        <Address label="콘솔 바로가기 링크" url={settings.links.console} />
      </ul>
    </section>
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
