import { Check, Copy, Plus } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { teamOf } from './aiExample'
import { daysSince, exactTime, shortNumber } from './format'
import { IssueForm } from './KeyIssue'
import { isWorking, keyState, type PrismKey, TEAMS } from './policyExample'
import { keyLimits, keysOf, revokeKey, rotateKey, store } from './policyStore'
import type { Login } from './tempLogin'

export const KEY_PAGE = '보안/Prism 키 관리'

const VIEWS: Record<string, (key: PrismKey) => boolean> = { '사용 가능': isWorking, '만료·폐기': (key) => !isWorking(key), 전체: () => true }
const DAYS = [30, 90, 180, 365]
/** MVP에서 정할 수 있는 범위는 0~168시간이다 */
const OVERLAPS: [hours: number, label: string][] = [
  [0, '바로 만료'],
  [24, '24시간'],
  [72, '3일'],
  [168, '7일'],
]
const day = (time: string) => exactTime(time).slice(0, 10)
const minute = (time: string) => exactTime(time).slice(0, 16)

type Open = { type: 'issue' } | { type: 'rotate' | 'revoke'; key: PrismKey }

/** 서비스마다 발급한 Prism 키. 항목과 규칙은 MVP의 /teams/{id}/keys와 같다. 아직 서버에 연결하지 않아서, 발급한 키로 게이트웨이를 부를 수는 없다 */
export function KeyPage({ login }: { login: Login }) {
  const ownTeam = teamOf(login)
  const [open, setOpen] = useState<Open | null>(null)
  const [view, setView] = useState('사용 가능')
  const [team, setTeam] = useState(ownTeam ?? '')
  const keys = store.keys.filter((key) => !team || key.team === team)
  // 곧 만료되는 것부터 보여준다. 만료·폐기는 최근 것부터다
  const shown = keys.filter(VIEWS[view]).sort((a, b) => Number(isWorking(b)) - Number(isWorking(a)) || (isWorking(a) ? 1 : -1) * (Date.parse(a.expires) - Date.parse(b.expires)))
  const close = () => setOpen(null)
  if (open?.type === 'issue') return <IssueForm team={team || TEAMS[0]} onBack={close} />
  return (
    <section className="card">
      <div className="card-head">
        <h2>Prism 키</h2>
        {!ownTeam && (
          <button className="primary" onClick={() => setOpen({ type: 'issue' })}>
            <Plus size={16} aria-hidden /> 키 발급
          </button>
        )}
      </div>
      <p className="muted">서비스가 Prism을 호출할 때 쓰는 키예요. 키마다 팀, 만료일, 사용할 수 있는 모델 별칭이 정해져요.</p>
      <div className="filters key-filters">
        <div className="tabs" role="group" aria-label="거르기">
          {Object.entries(VIEWS).map(([name, isIn]) => (
            <button key={name} aria-pressed={name === view} onClick={() => setView(name)}>
              {name} {keys.filter(isIn).length}
            </button>
          ))}
        </div>
        {!ownTeam && (
          <select aria-label="팀" value={team} onChange={(event) => setTeam(event.target.value)}>
            <option value="">모든 팀</option>
            {TEAMS.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        )}
      </div>
      <div className="key-table">
        <div className="small muted" aria-hidden>
          <span>서비스</span>
          <span>키</span>
          <span>허용 모델 별칭</span>
          <span>분당 한도</span>
          <span>발급일</span>
          <span>만료일</span>
          <span>상태</span>
        </div>
        {shown.length === 0 && <p className="muted home-empty">해당하는 키가 없어요.</p>}
        <ul>
          {shown.map((key) => {
            const state = keyState(key)
            return (
              <li key={key.id}>
                <span>
                  <b>{key.service}</b>
                  <span className="small muted policy-note">{key.team}</span>
                </span>
                <span className="small muted request-id">{key.prefix}…</span>
                <span className="small muted">
                  <span className="key-label">허용 모델 별칭 </span>
                  {key.aliases?.join(', ') ?? '전체'}
                </span>
                <span className="small muted">
                  <span className="key-label">분당 한도 </span>
                  {keyLimits(key).requests.toLocaleString('ko-KR')}회 · {shortNumber(keyLimits(key).tokens)} 토큰
                </span>
                <span className="small muted">
                  <span className="key-label">발급일 </span>
                  {day(key.created)}
                </span>
                <span className="small muted">
                  <span className="key-label">만료일 </span>
                  {day(key.expires)}
                </span>
                <State keyInfo={key} />
                {!ownTeam && (
                  <span className="key-buttons">
                    {(state === '사용 중' || state === '만료됨') && !key.replaced && (
                      <button aria-label={`${key.team} ${key.service} 키 교체`} onClick={() => setOpen({ type: 'rotate', key })}>
                        교체
                      </button>
                    )}
                    {isWorking(key) && (
                      <button aria-label={`${key.team} ${key.service} 키 폐기`} onClick={() => setOpen({ type: 'revoke', key })}>
                        폐기
                      </button>
                    )}
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      </div>
      {open?.type === 'rotate' && <RotateDialog keyInfo={open.key} onClose={close} />}
      {open?.type === 'revoke' && <RevokeDialog keyInfo={open.key} onClose={close} />}
    </section>
  )
}

function State({ keyInfo: key }: { keyInfo: PrismKey }) {
  const state = keyState(key)
  const left = -daysSince(key.expires)
  const note = { '사용 중': left > 7 ? '' : left > 0 ? `${left}일 뒤 만료` : '오늘 만료', 교체됨: `${minute(key.expires)}까지 동작`, 만료됨: '', 폐기됨: key.revoked && day(key.revoked) }[state]
  return (
    <span className="small">
      {state}
      {note && <span className={`policy-note ${state === '사용 중' ? 'step-text-80' : 'muted'}`}>{note}</span>}
    </span>
  )
}

/** 발급한 키의 원문을 한 번만 보여준다 */
export function Secret({ secret, onClose, children }: { secret: string; onClose: () => void; children?: ReactNode }) {
  const [copied, setCopied] = useState<boolean>() // 복사하지 못하면 false
  return (
    <>
      <h2 id="key-title">새 Prism 키</h2>
      <p className="notice warn policy-warn">이 창을 닫으면 키를 다시 볼 수 없어요. 지금 복사해서 서비스 설정에 넣어 주세요.</p>
      <p className="key-secret">
        <span className="request-id">{secret}</span>
        <button autoFocus onClick={() => navigator.clipboard.writeText(secret).then(() => setCopied(true), () => setCopied(false))}>
          {copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />} {copied ? '복사했어요' : '복사'}
        </button>
      </p>
      {copied === false && (
        <p role="alert" className="notice danger policy-warn">
          복사하지 못했어요. 키를 직접 선택해서 복사해 주세요.
        </p>
      )}
      {children}
      <div className="actions key-close">
        <button className="primary" onClick={onClose}>
          닫기
        </button>
      </div>
    </>
  )
}

function useDialog() {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return { dialog, close: () => dialog.current?.close() }
}

const DaysSelect = ({ label, value, onChange }: { label: string; value: number; onChange: (days: number) => void }) => (
  <label>
    {label}
    <select value={value} onChange={(event) => onChange(Number(event.target.value))}>
      {DAYS.map((days) => (
        <option key={days} value={days}>
          {days}일
        </option>
      ))}
    </select>
  </label>
)

function RotateDialog({ keyInfo: key, onClose }: { keyInfo: PrismKey; onClose: () => void }) {
  const { dialog, close } = useDialog()
  const [hours, setHours] = useState(24)
  const [days, setDays] = useState(90)
  const [secret, setSecret] = useState('')
  const isExpired = !isWorking(key)
  return (
    <dialog ref={dialog} onClose={onClose} onKeyDown={(event) => secret && event.key === 'Escape' && event.preventDefault()} aria-labelledby="key-title">
      {secret ? (
        <Secret secret={secret} onClose={close} />
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            setSecret(rotateKey(key, hours, days))
          }}
        >
          <h2 id="key-title">{key.service} 키를 교체할까요?</h2>
          <p className="muted">같은 팀, 허용 모델 별칭, 분당 한도로 새 키를 발급해요.</p>
          {!isExpired && (
            <label>
              이전 키를 함께 쓰는 시간
              <select value={hours} onChange={(event) => setHours(Number(event.target.value))}>
                {OVERLAPS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <span className="small muted">{hours === 0 ? '서비스 설정을 바꿀 때까지 요청이 거절돼요.' : '이 시간 안에 서비스 설정을 새 키로 바꿔 주세요. 원래 만료일이 더 빠르면 그때까지만 동작해요.'}</span>
            </label>
          )}
          <DaysSelect label="새 키 사용 기간" value={days} onChange={setDays} />
          <div className="actions">
            <button type="button" onClick={close}>
              취소
            </button>
            <button type="submit" className="primary">
              교체
            </button>
          </div>
        </form>
      )}
    </dialog>
  )
}

function RevokeDialog({ keyInfo: key, onClose }: { keyInfo: PrismKey; onClose: () => void }) {
  const { dialog, close } = useDialog()
  const hasOther = keysOf(key.team).some((other) => other.id !== key.id && other.service === key.service)
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="key-title">
      <h2 id="key-title">{key.service} 키를 폐기할까요?</h2>
      <p className="muted policy-warn">
        <span className="request-id">{key.prefix}…</span> 키로 오는 요청을 다음 요청부터 바로 거절해요. 되돌릴 수 없어요.
      </p>
      {!hasOther && <p className="notice warn policy-warn">이 서비스에 다른 키가 없어서 서비스가 멈춰요. 계속 써야 하면 폐기 대신 교체해 주세요.</p>}
      <div className="actions">
        <button autoFocus onClick={close}>
          취소
        </button>
        <button
          className="reject"
          onClick={() => {
            revokeKey(key.id)
            close()
          }}
        >
          폐기
        </button>
      </div>
    </dialog>
  )
}
