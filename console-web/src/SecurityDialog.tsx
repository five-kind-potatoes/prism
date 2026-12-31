import { X } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { consoleApi, type SecurityHit, type SecurityResult, type SecurityTask } from './consoleApi'
import { timeLabel } from './format'
import { useSend } from './KeyPage'
import { isAdmin } from './login'
import { pageLink } from './menu'
import { useSuspendPeriod } from './SuspendPeriod'

export function LevelLabel({ level }: { level: SecurityTask['level'] }) {
  return <span className={`status ${level === '심각' ? 'step-100' : 'step-80'}`}>{level}</span>
}

/** 창의 틀. Esc나 X로 닫으면 아무것도 바뀌지 않는다 */
export function Frame({ title, label, note, onClose, children }: { title: string; label?: ReactNode; note: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return (
    <dialog ref={dialog} className="security-dialog" onClose={onClose} aria-labelledby="security-title">
      <div className="security-title">
        {label}
        <h2 id="security-title">{title}</h2>
        <button type="button" className="icon" aria-label="닫기" onClick={() => dialog.current?.close()}>
          <X size={18} aria-hidden />
        </button>
      </div>
      <p className="muted">{note}</p>
      {children}
    </dialog>
  )
}

/** 화면 아래에 3초 동안 보이는 안내 */
export function useToast(): [ReactNode, (message: string) => void] {
  const [message, setMessage] = useState('')
  useEffect(() => {
    if (!message) return
    const timer = setTimeout(() => setMessage(''), 3000)
    return () => clearTimeout(timer)
  }, [message])
  return [
    <div className="toast-area" role="status">
      {message && <p className="toast">{message}</p>}
    </div>,
    setMessage,
  ]
}

/** 언제 어디서 생긴 일인지. 예: 마케팅팀 · 오늘 14:20 */
export const whereLabel = ({ place, at }: SecurityTask) => [place, at && timeLabel(at)].filter(Boolean).join(' · ')

export const Hits = ({ hits }: { hits: SecurityHit[] }) => (
  <>
    <h3>차단된 요청</h3>
    <ul className="rows security-hits" tabIndex={0} aria-label="차단된 요청">
      {hits.map((hit) => (
        <li key={hit.at}>
          <span className="muted">{timeLabel(hit.at).split(' ').at(-1)}</span>
          <span>{hit.task_name ?? hit.service}</span>
          <span>
            {Object.entries(hit.kinds)
              .map(([kind, count]) => `${kind} ${count}건`)
              .join(', ')}
          </span>
        </li>
      ))}
    </ul>
    <p className="small muted">질문 원문 미저장</p>
  </>
)

type Props = {
  task: SecurityTask
  /** 본인 계정은 중지할 수 없다 */
  isOwn: boolean
  onClose: () => void
  onDone: (result: SecurityResult) => void
}

/** 처리할 일 하나를 보고 판단한다. 판단은 서버에 남고, 계정 중지는 실제 계정을 멈춘다 */
export function ReviewDialog({ task, isOwn, onClose, onDone }: Props) {
  const [isBlocking, setIsBlocking] = useState(false)
  const [reason, setReason] = useState('')
  const { through, fields } = useSuspendPeriod()
  const { isSending, error, setError, send } = useSend()
  function finish(result: SecurityResult, suspension?: { reason: string; suspended_through: string | null }) {
    void send(async () => {
      await consoleApi.reviewSecurityTask(task, result, suspension)
      onDone(result)
    })
  }
  function block(event: FormEvent) {
    event.preventDefault()
    finish('계정 중지', { reason: reason.trim(), suspended_through: through })
  }
  return (
    <Frame title={task.title} label={<LevelLabel level={task.level} />} note={whereLabel(task)} onClose={onClose}>
      {task.type === 'info' && (
        <>
          <dl className="security-facts">
            <Fact name="이번 차단" value={`${task.count}회`} />
            <Fact name="최근 30일" value={`${task.month_count}회`} />
            <Fact name="이전 검토" value={task.past_reviews ? `${task.past_reviews}회` : '없음'} />
          </dl>
          <Hits hits={task.hits} />
          {!task.person && <p>직원 정보 없는 요청. 계정 중지 불가.</p>}
          {task.person && !task.account_id && <p>등록되지 않은 사번. 계정 중지 불가.</p>}
          {task.account_id && !task.is_active && <p>이미 중지된 계정.</p>}
        </>
      )}
      {task.type === 'login' && (
        <>
          <dl className="security-facts">
            <Fact name="실패" value={`${task.count}회`} />
            <Fact name="이전 검토" value={task.past_reviews ? `${task.past_reviews}회` : '없음'} />
          </dl>
          <p>본인 여부 확인 후 비밀번호 재설정 또는 계정 중지.{!isAdmin() && ' 전체 관리자에게 요청 필요.'}</p>
        </>
      )}
      {task.type === 'guard' && <p>모든 팀의 질문에 적용되는 기본 검사.</p>}
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {isBlocking ? (
        <form onSubmit={block} onChange={() => setError('')}>
          <label>
            중지 사유
            <input autoFocus required pattern=".*\S.*" maxLength={100} value={reason} placeholder="예: 주민등록번호 반복 입력" onChange={(event) => setReason(event.target.value)} />
          </label>
          {fields}
          <div className="security-actions">
            <button type="button" disabled={isSending} onClick={() => setIsBlocking(false)}>
              취소
            </button>
            <button type="submit" className="primary reject" disabled={isSending}>
              계정 중지
            </button>
          </div>
        </form>
      ) : (
        <div className="security-actions">
          {task.type === 'info' && (
            <>
              {task.is_active && !isOwn && (
                <button type="button" className="first security-block" disabled={isSending} onClick={() => setIsBlocking(true)}>
                  계정 중지
                </button>
              )}
              <button type="button" disabled={isSending} onClick={() => finish('개인정보 아님')}>
                개인정보 아님
              </button>
              <button type="button" className="primary" disabled={isSending} onClick={() => finish('개인정보 맞음')}>
                개인정보 맞음
              </button>
            </>
          )}
          {task.type === 'login' && (
            <>
              {isAdmin() && (
                <a className="first" href={pageLink('조직/사용자관리')}>
                  사용자관리
                </a>
              )}
              <button type="button" className="primary" disabled={isSending} onClick={() => finish('확인 완료')}>
                확인 완료
              </button>
            </>
          )}
          {task.type === 'guard' && (
            <>
              <a className="first" href={pageLink('보안/가드레일')}>
                가드레일에서 켜기
              </a>
              <button type="button" disabled={isSending} onClick={() => finish('꺼진 상태 유지')}>
                꺼진 상태 유지
              </button>
            </>
          )}
        </div>
      )}
    </Frame>
  )
}

export function Fact({ name, value }: { name: string; value: string }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{value}</dd>
    </div>
  )
}
