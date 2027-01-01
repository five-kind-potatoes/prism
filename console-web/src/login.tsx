import { type FormEvent, type ReactNode, useEffect, useState } from 'react'
import { consoleApi, ConsoleError, LOGIN_ENDED, type Me, type Permission } from './consoleApi'
import { useLoad, Waiting } from './load'
import { pageLink } from './menu'
import { SOCIAL_NAMES, SocialLogo, SOCIALS } from './socials'

let me: Me | null = null

/** 회사 로그인을 마치지 못하고 돌아온 까닭. 서버(app/company_login.py)가 주소에 붙여 보낸다 */
const REASONS: Record<string, string> = {
  off: '사용 중지된 로그인 방식.',
  unknown: '프리즘 미등록 직원. 전체 관리자에게 등록 요청 필요.',
  not_company: '회사 계정 아님. 회사에서 받은 계정으로 로그인 필요.',
  other_account: '다른 회사 계정과 연결된 직원. 전체 관리자에게 연결 해제 요청 필요.',
  cancelled: '로그인 취소 또는 거절.',
  expired: '로그인 시간 초과 또는 다른 창에서 시작한 로그인. 재시도 필요.',
  no_value: '로그인 서버에서 사번·이메일 미전달 또는 미인증 이메일 전달. 로그인 서버 담당자 확인 필요.',
  refused: '로그인 서버에서 거절. 클라이언트 ID, 클라이언트 시크릿, 등록 주소 확인 필요.',
  failed: '로그인 서버 연결 실패. 잠시 후 재시도.',
}
/** 주소에서 결과를 한 번 읽고 지운다. 새로고침하면 다시 나오지 않는다 */
function takeResult(name: string): string | null {
  const query = new URLSearchParams(location.search)
  const found = query.get(name)
  if (found !== null) history.replaceState(null, '', location.pathname + location.hash)
  return found
}
const loginError = takeResult('login_error')
/** 회사 로그인을 다녀오면 # 뒤의 주소가 사라진다. 열려던 화면을 적어 두었다가 돌아오면 연다 */
const RETURN_TO = 'prism-return'
const returnTo = sessionStorage.getItem(RETURN_TO)
if (returnTo && !location.hash) history.replaceState(null, '', location.pathname + location.search + returnTo)
sessionStorage.removeItem(RETURN_TO)
/** 연결 시험의 결과. 통과했으면 passed. 시험하고 돌아오면 설정 화면을 다시 연다 */
const testFrom = new URLSearchParams(location.search).get('login_from') // takeResult가 주소를 지우기 전에 읽는다
const testCode = takeResult('login_test')
if (testCode !== null) history.replaceState(null, '', location.pathname + pageLink('보안/로그인 관리'))
export const loginTest = testCode === null ? null : { from: SOCIALS.find((name) => name === testFrom) ?? ('company' as const), isPassed: testCode === 'passed', reason: REASONS[testCode] ?? REASONS.failed }

/**
 * 지금 로그인한 사람이 이 일을 할 수 있는지. 전체 관리자는 모두 할 수 있다.
 * 팀 번호를 주지 않으면 한 팀에라도 권한이 있는지 본다.
 * 메뉴와 단추를 숨기는 데만 쓴다. 실제로 막는 것은 서버다.
 */
export function can(permission: Permission, teamId?: number): boolean {
  if (!me) return false
  const teams = me.permissions[permission]
  return teams === null || (teams !== undefined && (teamId === undefined || teams.includes(teamId)))
}

/** 지금 로그인한 사람. 내보낸 파일의 출력자로 적는다 */
export const whoAmI = () => me

/** 전체 관리자만 할 수 있는 일에 쓴다 */
export const isAdmin = () => me?.role === 'admin'

/** 화면이 권한에 따라 다르게 읽을 때 쓴다. 권한이 없으면 서버를 부르지 않는다 */
export const ifCan = <T,>(permission: Permission, load: () => Promise<T>, other: T): Promise<T> => (can(permission) ? load() : Promise.resolve(other))

/** 로그인하지 않았으면 아무것도 읽지 않고 로그인 화면을 보여준다 */
export function LoginGate({ children }: { children: (me: Me) => ReactNode }) {
  const loaded = useLoad<{ me: Me | null }>(() =>
    consoleApi.me().then(
      (found) => ({ me: found }),
      (reason: unknown) => {
        if (reason instanceof ConsoleError && reason.status === 401) return { me: null }
        throw reason
      },
    ),
  )
  const [isEnded, setIsEnded] = useState(false)
  // 화면을 보던 중에 로그인이 끝나면 어느 요청이든 401을 받는다
  useEffect(() => {
    const end = () => setIsEnded(true)
    addEventListener(LOGIN_ENDED, end)
    return () => removeEventListener(LOGIN_ENDED, end)
  }, [])
  if (!loaded.data) {
    return (
      <div className="login-page">
        <Waiting {...loaded} />
      </div>
    )
  }
  if (!loaded.data.me || isEnded) return <LoginPage isEnded={isEnded} />
  me = loaded.data.me
  return children(me)
}

export function LoginPage({ isEnded, tag = '관리자 콘솔' }: { isEnded: boolean; tag?: string }) {
  const [loginId, setLoginId] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState(isEnded ? '로그인 만료. 재로그인 필요.' : loginError ? (REASONS[loginError] ?? REASONS.failed) : '')
  // 방식을 읽지 못해도 전체 관리자가 들어올 수 있게 비밀번호 칸은 보여준다
  const loaded = useLoad(() => consoleApi.loginMethods())
  const methods = loaded.data ?? { password: loaded.error !== '', company: false, google: false, microsoft: false }
  const [isAdminOpen, setIsAdminOpen] = useState(false)
  // 직원이 쓸 방식이 하나도 없으면 전체 관리자만 들어올 수 있다
  const isAdminOnly = loaded.data !== null && !methods.password
  const socials = SOCIALS.filter((name) => methods[name])
  const hasForm = methods.password || isAdminOpen || (isAdminOnly && !methods.company && socials.length === 0)
  const keepPage = () => sessionStorage.setItem(RETURN_TO, location.hash)
  const [isSending, setIsSending] = useState(false)
  async function login(event: FormEvent) {
    event.preventDefault()
    setError('')
    setIsSending(true)
    try {
      await consoleApi.login(loginId.trim(), password)
      location.reload() // 앞사람이 보던 값이 남지 않게 화면을 새로 연다
    } catch (reason) {
      setError((reason as Error).message)
      setPassword('')
      setIsSending(false)
    }
  }
  return (
    <main className="login-page">
      <form className="card" onSubmit={login}>
        <div>
          <span className="logo">Prism</span> <span className="tag">{tag}</span>
        </div>
        {hasForm && isAdminOnly && <p className="muted">전체 관리자 전용</p>}
        {hasForm && (
          <>
            <label>
              아이디(사번)
              <input autoFocus required value={loginId} maxLength={100} autoComplete="username" autoCapitalize="none" spellCheck={false} onChange={(event) => setLoginId(event.target.value)} />
            </label>
            <label>
              비밀번호
              <input required type="password" value={password} maxLength={200} autoComplete="current-password" onChange={(event) => setPassword(event.target.value)} />
            </label>
          </>
        )}
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        {hasForm && (
          <button type="submit" className="primary" disabled={isSending}>
            로그인
          </button>
        )}
        {methods.company && (
          <a className={hasForm ? undefined : 'primary'} href="/api/auth/company/start" onClick={keepPage}>
            회사 계정으로 로그인
          </a>
        )}
        {socials.map((name) => (
          <a key={name} href={`/api/auth/company/start?provider=${name}`} onClick={keepPage}>
            <span className="login-name">
              <SocialLogo name={name} /> {SOCIAL_NAMES[name]} 계정으로 로그인
            </span>
          </a>
        ))}
        {hasForm ? (
          <p className="small muted">비밀번호 분실: {isAdminOnly && '다른 '}전체 관리자에게 문의</p>
        ) : isAdminOnly && (
          <button type="button" className="link small muted" onClick={() => setIsAdminOpen(true)}>
            전체 관리자 비밀번호로 로그인
          </button>
        )}
      </form>
    </main>
  )
}

export async function logout() {
  await consoleApi.logout()
  sessionStorage.clear() // 열어 둔 탭
  location.replace(location.pathname)
}
