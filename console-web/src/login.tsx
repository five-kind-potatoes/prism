import { type FormEvent, type ReactNode, useEffect, useState } from 'react'
import { consoleApi, ConsoleError, LOGIN_ENDED, type Me, type Permission } from './consoleApi'
import { useLoad, Waiting } from './load'
import { pageLink } from './menu'

let me: Me | null = null

/** 회사 로그인을 마치지 못하고 돌아온 까닭. 서버(app/company_login.py)가 주소에 붙여 보낸다 */
const REASONS: Record<string, string> = {
  off: '회사 로그인이 꺼져 있어요.',
  unknown: '프리즘에 등록되지 않은 직원이에요. 전체 관리자에게 등록을 요청해 주세요.',
  other_account: '이미 다른 회사 계정과 연결된 직원이에요. 전체 관리자에게 연결 끊기를 요청해 주세요.',
  no_permission: '콘솔 권한이 없어요. 전체 관리자에게 권한을 요청해 주세요.',
  cancelled: '회사 로그인을 취소했거나 회사에서 거절했어요.',
  expired: '로그인을 시작한 지 오래됐거나 다른 창에서 시작했어요. 다시 시도해 주세요.',
  no_value: '회사가 직원을 찾을 이메일이나 사번을 보내지 않았거나, 확인되지 않은 이메일을 보냈어요. 회사 로그인 담당자에게 확인해 주세요.',
  refused: '회사 로그인 서버가 거절했어요. 클라이언트 ID, 클라이언트 시크릿, 로그인 서버에 등록한 주소를 확인해 주세요.',
  failed: '회사 로그인 서버와 연결하지 못했어요. 잠시 후 다시 시도해 주세요.',
}
/** 주소에서 결과를 한 번 읽고 지운다. 새로고침하면 다시 나오지 않는다 */
function takeResult(name: string): string | null {
  const query = new URLSearchParams(location.search)
  const found = query.get(name)
  if (found !== null) history.replaceState(null, '', location.pathname + location.hash)
  return found
}
const loginError = takeResult('login_error')
/** 연결 시험의 결과. 통과했으면 passed. 시험하고 돌아오면 설정 화면을 다시 연다 */
const testCode = takeResult('login_test')
if (testCode !== null) history.replaceState(null, '', location.pathname + pageLink('설정/로그인 설정'))
export const loginTest = testCode === null ? null : { isPassed: testCode === 'passed', reason: REASONS[testCode] ?? REASONS.failed }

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

function LoginPage({ isEnded }: { isEnded: boolean }) {
  const [loginId, setLoginId] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState(isEnded ? '로그인이 끝났어요. 다시 로그인해 주세요.' : loginError ? (REASONS[loginError] ?? REASONS.failed) : '')
  // 방식을 읽지 못해도 전체 관리자가 들어올 수 있게 비밀번호 칸은 보여준다
  const loaded = useLoad(() => consoleApi.loginMethods())
  const methods = loaded.data ?? { password: loaded.error !== '', company: false }
  const [isAdminOpen, setIsAdminOpen] = useState(false)
  // 직원이 쓸 방식이 하나도 없으면 전체 관리자만 들어올 수 있다
  const isAdminOnly = loaded.data !== null && !methods.password
  const hasForm = methods.password || isAdminOpen || (isAdminOnly && !methods.company)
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
          <span className="logo">Prism</span> <span className="tag">관리자 콘솔</span>
        </div>
        {hasForm && isAdminOnly && <p className="muted">전체 관리자의 아이디와 비밀번호로 로그인해 주세요.</p>}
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
          <a className={hasForm ? undefined : 'primary'} href="/api/auth/company/start">
            회사 계정으로 로그인
          </a>
        )}
        {hasForm ? (
          <p className="small muted">비밀번호를 잊었으면 {isAdminOnly && '다른 '}전체 관리자에게 재설정을 요청해 주세요.</p>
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
