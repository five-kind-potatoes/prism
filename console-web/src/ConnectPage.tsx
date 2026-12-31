import { type FormEvent, useState } from 'react'
import { type Connector, consoleApi, ConsoleError } from './consoleApi'
import { useLoad, Waiting } from './load'
import { LoginPage } from './login'

/** 연결 프로그램(prism-setup)이 브라우저로 연 요청 */
type Request = { port: number; challenge: string; state: string; name: string; at: number }
const STORE = 'prism-connect'
const MINUTES = 10

/**
 * 주소에서 요청을 한 번 읽어 이 탭에만 적어 둔다. 회사 로그인을 다녀와도 이어진다.
 * 돌려줄 곳은 포트 번호만 받는다. 그래서 다른 컴퓨터로는 보낼 수 없다.
 */
function readRequest(): Request | null {
  const query = new URLSearchParams(location.search)
  if (query.has('connect')) {
    const port = Number(query.get('connect'))
    const [challenge, state, name] = ['challenge', 'state', 'name'].map((key) => query.get(key) ?? '')
    history.replaceState(null, '', location.pathname)
    sessionStorage.removeItem(STORE)
    if (Number.isInteger(port) && port >= 1024 && port <= 65535 && /^[\w-]{43}$/.test(challenge) && /^[\w-]{16,100}$/.test(state) && name.trim()) {
      sessionStorage.setItem(STORE, JSON.stringify({ port, challenge, state, name: name.trim().slice(0, 100), at: Date.now() }))
    }
  }
  const saved = sessionStorage.getItem(STORE)
  if (!saved) return null
  const request = JSON.parse(saved) as Request
  if (Date.now() - request.at < MINUTES * 60_000) return request
  sessionStorage.removeItem(STORE)
  return null
}
export const connecting = readRequest()

/** 이 PC에서 기다리는 연결 프로그램에 결과를 넘긴다 */
function giveBack({ port, state }: Request, result: Record<string, string>) {
  sessionStorage.removeItem(STORE)
  location.replace(`http://127.0.0.1:${port}/callback?${new URLSearchParams({ ...result, state })}`)
}

/** 직원이 로그인하고 이 PC의 연결을 승인하는 화면. 콘솔 역할이 없어도 쓴다 */
export function ConnectPage({ request }: { request: Request }) {
  const loaded = useLoad<{ who: Connector | null }>(() =>
    consoleApi.connector().then(
      (who) => ({ who }),
      (reason: unknown) => {
        if (reason instanceof ConsoleError && reason.status === 401) return { who: null }
        throw reason
      },
    ),
  )
  const [isSending, setIsSending] = useState(false)
  const [error, setError] = useState('')
  if (!loaded.data) {
    return (
      <div className="login-page">
        <Waiting {...loaded} />
      </div>
    )
  }
  const { who } = loaded.data
  if (!who) return <LoginPage isEnded={false} tag="개발 도구 연결" />

  async function approve(event: FormEvent) {
    event.preventDefault()
    setError('')
    setIsSending(true)
    try {
      const { code } = await consoleApi.approveTool(request.challenge, request.name)
      giveBack(request, { code })
    } catch (reason) {
      setError((reason as Error).message)
      setIsSending(false)
    }
  }
  async function changeAccount() {
    await consoleApi.logout()
    location.reload()
  }
  return (
    <main className="login-page">
      <form className="card" onSubmit={approve}>
        <div>
          <span className="logo">Prism</span> <span className="tag">개발 도구 연결</span>
        </div>
        <h1>이 PC를 연결할까요?</h1>
        <dl className="connect-facts">
          <dt>직원</dt>
          <dd>
            {who.name} ({who.employee_no})
          </dd>
          <dt>팀</dt>
          <dd>{who.team ?? '없음'}</dd>
          <dt>PC</dt>
          <dd>{request.name}</dd>
        </dl>
        {who.is_allowed ? (
          <p className="small muted">연결하면 이 PC의 Claude Code와 Codex가 이 계정으로 Prism을 써요. 방금 연결 프로그램을 실행하지 않았다면 취소해 주세요.</p>
        ) : (
          <p className="notice danger">소속 팀은 아직 개발 도구를 로그인으로 쓸 수 없어요. 관리자에게 문의해 주세요.</p>
        )}
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        {who.is_allowed && (
          <button type="submit" className="primary" disabled={isSending}>
            연결
          </button>
        )}
        <button type="button" disabled={isSending} onClick={() => giveBack(request, { error: 'cancelled' })}>
          취소
        </button>
        <button type="button" className="link small muted" disabled={isSending} onClick={() => void changeAccount()}>
          다른 계정으로 로그인
        </button>
      </form>
    </main>
  )
}
