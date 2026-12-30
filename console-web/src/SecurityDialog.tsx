import { X } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { pageLink } from './menu'
import type { BlockedUser, Hit, Result, Task } from './securityExample'

export function LevelLabel({ level }: { level: Task['level'] }) {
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

type Props = {
  task: Task
  onClose: () => void
  /** 할 일을 목록에서 지우고 작업 기록에 남긴다 */
  onDone: (result: Result, reason?: string) => void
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

export const Hits = ({ hits }: { hits: Hit[] }) => (
  <>
    <h3>차단된 요청</h3>
    <ul className="rows security-hits">
      {hits.map((hit) => (
        <li key={hit.time}>
          <span className="muted">{hit.time}</span>
          <span>{hit.task}</span>
          <span>
            {hit.kind} {hit.count}건
          </span>
        </li>
      ))}
    </ul>
    <p className="small muted">질문 원문 미저장</p>
  </>
)

export function ReviewDialog({ task, onClose, onDone }: Props) {
  const [isBlocking, setIsBlocking] = useState(false)
  const [reason, setReason] = useState('')
  const done = (
    <button type="button" className="primary" onClick={() => onDone('확인 완료')}>
      확인 완료
    </button>
  )
  function block(event: FormEvent) {
    event.preventDefault()
    if (reason.trim()) onDone('사용자 차단', reason.trim())
  }
  return (
    <Frame title={task.title} label={<LevelLabel level={task.level} />} note={`${task.team} · ${task.time}`} onClose={onClose}>
      {task.type === 'info' && (
        <>
          <dl className="security-facts">
            <Fact name="이번 차단" value={`${task.hits.length}회`} />
            <Fact name="최근 30일" value={`${task.monthCount}회`} />
            <Fact name="이전 사용자 차단" value={task.pastBlocks ? `${task.pastBlocks}회` : '없음'} />
          </dl>
          <Hits hits={task.hits} />
          {isBlocking ? (
            <form onSubmit={block}>
              <label>
                차단 사유
                <input autoFocus required maxLength={100} value={reason} placeholder={`예: ${task.kind} 반복 입력`} onChange={(event) => setReason(event.target.value)} />
              </label>
              <div className="security-actions">
                <button type="button" onClick={() => setIsBlocking(false)}>
                  취소
                </button>
                <button type="submit" className="primary reject" disabled={!reason.trim()}>
                  {task.user} 차단
                </button>
              </div>
            </form>
          ) : (
            <div className="security-actions">
              <button type="button" className="first" onClick={() => onDone('잘못 찾음')}>
                잘못 찾음
              </button>
              <button type="button" className="security-block" onClick={() => setIsBlocking(true)}>
                사용자 차단
              </button>
              {done}
            </div>
          )}
        </>
      )}
      {task.type === 'login' && (
        <>
          <dl className="security-facts">
            <Fact name="실패" value={`${task.count}회`} />
            <Fact name="로그인 잠금" value="10분" />
          </dl>
          <p>본인 여부 확인 후 비밀번호 재설정 또는 계정 중지.</p>
          <div className="security-actions">
            <a className="first" href={pageLink('조직/사용자관리')}>
              사용자관리
            </a>
            {done}
          </div>
        </>
      )}
      {task.type === 'guard' && (
        <>
          <p>
            {task.team} 질문에 {task.guard} 검사 미적용.
          </p>
          <div className="security-actions">
            <button type="button" className="first" onClick={() => onDone('꺼진 상태 유지')}>
              꺼진 상태 유지
            </button>
            <button type="button" className="primary" onClick={() => onDone('검사 켜기')}>
              검사 켜기
            </button>
          </div>
        </>
      )}
    </Frame>
  )
}

export function BlockedDialog({ blocked, onClose, onRelease }: { blocked: BlockedUser; onClose: () => void; onRelease: () => void }) {
  return (
    <Frame title={`${blocked.user} 차단 중`} note={`${blocked.team} · ${blocked.since}부터`} onClose={onClose}>
      <dl className="security-facts">
        <Fact name="차단 사유" value={blocked.reason} />
      </dl>
      <div className="security-actions">
        <button type="button" className="primary" onClick={onRelease}>
          차단 해제
        </button>
      </div>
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
