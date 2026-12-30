import { RotateCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { consoleApi, ConsoleError, LOGIN_ENDED, type Me } from './consoleApi'

const WARN_SECONDS = 10 * 60

const clock = (seconds: number) => `${Math.floor(seconds / 3600)}:${[Math.floor(seconds / 60) % 60, seconds % 60].map((part) => String(part).padStart(2, '0')).join(':')}`

/** 남은 로그인 시간과 새로고침 단추. 10분 남으면 붉게 바뀐다. 쓰던 내용은 그대로 둔다 */
export function LoginTimer({ me }: { me: Me }) {
  const [endsAt, setEndsAt] = useState(() => Date.now() + me.expires_in * 1000)
  const [now, setNow] = useState(Date.now)
  const [isSending, setIsSending] = useState(false)
  const [error, setError] = useState('')
  const left = Math.max(0, Math.ceil((endsAt - now) / 1000))
  const stage = left === 0 ? 'ended' : left <= WARN_SECONDS ? 'soon' : ''
  const checked = useRef('')
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])
  async function update(load: () => Promise<Me>) {
    try {
      const found = await load()
      // 다른 탭에서 다른 사람으로 로그인했으면 이 탭의 로그인은 끝난 것이다
      if (found.employee_no !== me.employee_no) return void dispatchEvent(new Event(LOGIN_ENDED))
      setNow(Date.now())
      setEndsAt(Date.now() + found.expires_in * 1000)
    } catch (reason) {
      if (reason instanceof ConsoleError && reason.status === 401) dispatchEvent(new Event(LOGIN_ENDED))
      else throw reason
    }
  }
  // 다른 탭에서 시간을 늘렸을 수 있어, 붉게 바뀌거나 끝날 때 서버에 한 번 묻는다
  useEffect(() => {
    if (stage === checked.current) return
    checked.current = stage
    if (stage) update(consoleApi.me).catch(() => {})
  }, [stage])
  async function refresh() {
    setIsSending(true)
    setError('')
    await update(consoleApi.refreshLogin).catch(() => setError('시간을 늘리지 못했어요. 다시 눌러 주세요.'))
    setIsSending(false)
  }
  return (
    <div className={`login-timer ${stage && 'soon'}`} title={error || '남은 로그인 시간'}>
      <span role="timer" aria-label="남은 로그인 시간">
        {clock(left)}
      </span>
      <button className="icon" disabled={isSending} aria-label="로그인 시간 새로고침" title="로그인 시간을 3시간으로 다시 늘리기" onClick={() => void refresh()}>
        <RotateCw size={14} aria-hidden />
      </button>
      <span className="sr-only" role="status">
        {error || (stage === 'soon' && '로그인이 10분 안에 끝나요')}
      </span>
    </div>
  )
}
