import { Check, Copy, Download, Plus } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { consoleApi, type TeamKey } from './consoleApi'
import { daysSince, exactTime, shortNumber } from './format'
import { IssueForm } from './KeyIssue'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { ToolLoginTeams } from './ToolLoginTeams'
import { SETUP_DOWNLOAD_URL, SETUP_FILENAME } from './toolSetup'

export const KEY_PAGE = '보안/Prism 키 관리'

/** 교체한 키도 만료 전까지는 동작한다 */
const isWorking = ({ status }: TeamKey) => status === '사용 중' || status === '교체됨'
const isOff = ({ status }: TeamKey) => status === '꺼짐'
/** 켜져 있거나, 꺼 두었지만 다시 켤 수 있다 */
const isAlive = (key: TeamKey) => isWorking(key) || isOff(key)
const VIEWS: Record<string, (key: TeamKey) => boolean> = { '사용 가능': isWorking, 꺼짐: isOff, '만료·폐기': (key) => !isAlive(key), 전체: () => true }
/** 전체에서 보이는 순서. 쓰는 키, 꺼 둔 키, 끝난 키 */
const rank = (key: TeamKey) => (isWorking(key) ? 0 : isOff(key) ? 1 : 2)
const DAYS = [30, 90, 180, 365]
/** 서버가 받는 범위는 0~168시간이다 */
const OVERLAPS: [hours: number, label: string][] = [
  [0, '바로 만료'],
  [24, '24시간'],
  [72, '3일'],
  [168, '7일'],
]
const day = (time: string) => exactTime(time).slice(0, 10)
const minute = (time: string) => exactTime(time).slice(0, 16)

type Open = { type: 'issue' | 'tools' } | { type: 'rotate' | 'revoke' | 'off'; key: TeamKey }

/** 만료되지 않는 키는 가장 나중으로 본다 */
const endOf = ({ expires_at }: TeamKey) => (expires_at === null ? Number.MAX_SAFE_INTEGER : Date.parse(expires_at))

/** 목록이 길어도 고른 키가 보이게 한다 */
const showRow = (row: HTMLLIElement | null) => row?.scrollIntoView({ block: 'center' })

/** 서비스마다 발급한 Prism 키. 발급하거나 끄거나 폐기하면 다음 요청부터 바로 적용된다 */
export function KeyPage({ focusId }: { /** 보안총괄에서 고른 키 */ focusId?: number }) {
  const loaded = useLoad(consoleApi.keys)
  const all = loaded.data ?? []
  const [open, setOpen] = useState<Open | null>(null)
  const focused = all.find(({ id }) => id === focusId)
  const [picked, setView] = useState('')
  const view = picked || (focused ? Object.keys(VIEWS).find((name) => VIEWS[name](focused))! : '사용 가능')
  const [team, setTeam] = useState('')
  const teams = [...new Set(all.map((key) => key.team))].sort()
  const keys = all.filter((key) => !team || key.team === team)
  // 곧 만료되는 것부터 보여준다. 만료·폐기는 최근 것부터다
  const shown = keys.filter(VIEWS[view]).sort((a, b) => rank(a) - rank(b) || (isAlive(a) ? 1 : -1) * (endOf(a) - endOf(b)))
  // 응답을 받지 못했어도 서버에서는 바뀌었을 수 있어, 닫을 때 항상 다시 읽는다
  const close = () => {
    setOpen(null)
    loaded.retry()
  }
  const { isSending, error, send } = useSend()
  const turnOn = (key: TeamKey) =>
    void send(async () => {
      await consoleApi.switchKey(key, true).finally(loaded.retry)
    })
  /** 같은 서비스에서 지금 쓸 수 있는 다른 키. 교체한 지 얼마 안 되면 있다 */
  const hasOther = (key: TeamKey) => all.some((other) => isWorking(other) && other.id !== key.id && other.team_id === key.team_id && other.name === key.name)
  if (open?.type === 'issue') return <IssueForm teamName={team} onBack={close} />
  return (
    <section className="card key-card">
      <div className="card-head">
        <h2>Prism 키</h2>
        <div className="key-head-actions">
          <a className="button" href={SETUP_DOWNLOAD_URL} download={SETUP_FILENAME}>
            <Download size={16} aria-hidden /> 연결 프로그램 (.exe)
          </a>
          {can('key.edit') && <button onClick={() => setOpen({ type: 'tools' })}>개발 도구 로그인</button>}
          {can('key.edit') && (
            <button className="primary" onClick={() => setOpen({ type: 'issue' })}>
              <Plus size={16} aria-hidden /> 키 발급
            </button>
          )}
        </div>
      </div>
      <p className="muted">서비스나 직원의 개발 도구가 Prism을 호출할 때 쓰는 키예요. 키마다 팀, 만료일, 사용할 수 있는 모델 별칭이 정해져요.</p>
      <div className="filters key-filters">
        <div className="tabs" role="group" aria-label="거르기">
          {Object.entries(VIEWS).map(([name, isIn]) => (
            <button key={name} aria-pressed={name === view} onClick={() => setView(name)}>
              {name} {keys.filter(isIn).length}
            </button>
          ))}
        </div>
        <select aria-label="팀" value={team} onChange={(event) => setTeam(event.target.value)}>
          <option value="">모든 팀</option>
          {teams.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </div>
      {(!loaded.data || loaded.error) && <Waiting {...loaded} />}
      <Failure error={error} />
      <div className="key-table" tabIndex={0} role="region" aria-label="Prism 키 목록">
        <div className="small muted" aria-hidden>
          <span>서비스</span>
          <span>키</span>
          <span>허용 모델 별칭</span>
          <span>분당 한도</span>
          <span>발급일</span>
          <span>만료일</span>
          <span>상태</span>
        </div>
        {loaded.data && shown.length === 0 && <p className="muted home-empty">해당하는 키가 없어요.</p>}
        <ul>
          {shown.map((key) => {
            return (
              <li key={key.id} className={key === focused ? 'focused' : undefined} ref={key === focused ? showRow : undefined}>
                <span>
                  <b>{key.name}</b>
                  <span className="small muted policy-note">
                    {key.team}
                    {key.employee && ` · ${key.employee}의 키`}
                  </span>
                </span>
                <span className="small muted request-id">{key.key_prefix}…</span>
                <span className="small muted">
                  <span className="key-label">허용 모델 별칭 </span>
                  {key.allowed_aliases?.join(', ') ?? '전체'}
                </span>
                <span className="small muted">
                  <span className="key-label">분당 한도 </span>
                  {key.requests_per_minute.toLocaleString('ko-KR')}회 · {shortNumber(key.tokens_per_minute)} 토큰
                </span>
                <span className="small muted">
                  <span className="key-label">발급일 </span>
                  {day(key.created_at)}
                </span>
                <span className="small muted">
                  <span className="key-label">만료일 </span>
                  {key.expires_at ? day(key.expires_at) : '없음'}
                </span>
                <State keyInfo={key} isBusy={isSending} onSwitch={can('key.edit', key.team_id) && isAlive(key) ? () => (isOff(key) ? turnOn(key) : setOpen({ type: 'off', key })) : undefined} />
                <span className="key-buttons">
                  {can('key.edit', key.team_id) && !key.revoked_at && !key.replaced_at && (
                    <button aria-label={`${key.team} ${key.name} 키 교체`} onClick={() => setOpen({ type: 'rotate', key })}>
                      교체
                    </button>
                  )}
                  {can('key.edit', key.team_id) && isAlive(key) && (
                    <button aria-label={`${key.team} ${key.name} 키 폐기`} onClick={() => setOpen({ type: 'revoke', key })}>
                      폐기
                    </button>
                  )}
                </span>
              </li>
            )
          })}
        </ul>
      </div>
      {open?.type === 'tools' && <ToolLoginTeams onClose={close} />}
      {open?.type === 'rotate' && <RotateDialog keyInfo={open.key} onClose={close} />}
      {open?.type === 'revoke' && <RevokeDialog keyInfo={open.key} hasOther={hasOther(open.key)} onClose={close} />}
      {open?.type === 'off' && <OffDialog keyInfo={open.key} hasOther={hasOther(open.key)} onClose={close} />}
    </section>
  )
}

/** onSwitch가 있으면 누를 수 있는 스위치로, 없으면 글자로만 보여준다 */
function State({ keyInfo: key, isBusy, onSwitch }: { keyInfo: TeamKey; isBusy: boolean; onSwitch?: () => void }) {
  const { status: state, expires_at: expires } = key
  const left = expires ? -daysSince(expires) : Infinity
  const note = { '사용 중': left > 7 ? '' : left > 0 ? `${left}일 뒤 만료` : '오늘 만료', 교체됨: expires && `${minute(expires)}까지 동작`, 꺼짐: key.disabled_at && day(key.disabled_at), 만료됨: '', 폐기됨: key.revoked_at && day(key.revoked_at) }[state]
  return (
    <span className="small key-state">
      {onSwitch ? (
        <button role="switch" aria-checked={isWorking(key)} aria-label={`${key.team} ${key.name} 키 사용`} className="policy-switch" disabled={isBusy} onClick={onSwitch}>
          <i aria-hidden />
          {state}
        </button>
      ) : (
        <span className={`state ${isWorking(key) ? 'on' : ''}`}>{state}</span>
      )}
      {note && <span className={`policy-note ${state === '사용 중' ? 'step-text-80' : 'muted'}`}>{note}</span>}
    </span>
  )
}

/** 발급한 키나 비밀번호의 원문을 한 번만 보여준다 */
export function Secret({
  secret,
  onClose,
  children,
  title = '새 Prism 키',
  notice = '이 창을 닫으면 키를 다시 볼 수 없어요. 지금 복사해서 서비스 설정에 넣어 주세요.',
}: {
  secret: string
  onClose: () => void
  children?: ReactNode
  title?: string
  notice?: string
}) {
  const [copied, setCopied] = useState<boolean>() // 복사하지 못하면 false
  return (
    <>
      <h2 id="key-title">{title}</h2>
      <p className="notice warn policy-warn">{notice}</p>
      <p className="key-secret">
        <span className="request-id">{secret}</span>
        <button autoFocus onClick={() => navigator.clipboard.writeText(secret).then(() => setCopied(true), () => setCopied(false))}>
          {copied ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />} {copied ? '복사했어요' : '복사'}
        </button>
      </p>
      {copied === false && (
        <p role="alert" className="notice danger policy-warn">
          복사하지 못했어요. 글자를 직접 선택해서 복사해 주세요.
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

/** 서버에 보내는 동안 단추를 잠그고, 실패하면 이유를 보여준다 */
export function useSend() {
  const [isSending, setIsSending] = useState(false)
  const [error, setError] = useState('')
  async function send(work: () => Promise<void>) {
    setError('')
    setIsSending(true)
    await work().catch((reason: Error) => setError(reason.message))
    setIsSending(false)
  }
  return { isSending, error, setError, send }
}

const Failure = ({ error }: { error: string }) =>
  error && (
    <p role="alert" className="notice danger policy-warn">
      {error}
    </p>
  )

function RotateDialog({ keyInfo: key, onClose }: { keyInfo: TeamKey; onClose: () => void }) {
  const { dialog, close } = useDialog()
  const [hours, setHours] = useState(24)
  const [days, setDays] = useState(90)
  const [secret, setSecret] = useState('')
  const { isSending, error, send } = useSend()
  const isExpired = !isWorking(key)
  return (
    <dialog ref={dialog} onClose={onClose} onKeyDown={(event) => (secret || isSending) && event.key === 'Escape' && event.preventDefault()} aria-labelledby="key-title">
      {secret ? (
        <Secret secret={secret} onClose={close}>
          <div className="issued-setup-card">
            <div>
              <h3>Windows 연결 프로그램</h3>
              <p className="small muted">Claude Code·Codex CLI에서 이 키로 바로 교체하려면 실행해서 새 키를 붙여넣으세요.</p>
            </div>
            <a className="button" href={SETUP_DOWNLOAD_URL} download={SETUP_FILENAME}>
              <Download size={16} aria-hidden /> prism-setup.exe
            </a>
          </div>
        </Secret>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void send(async () => setSecret((await consoleApi.rotateKey(key, { overlap_hours: hours, expires_in_days: days })).key))
          }}
        >
          <h2 id="key-title">{key.name} 키를 교체할까요?</h2>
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
          <Failure error={error} />
          <div className="actions">
            <button type="button" disabled={isSending} onClick={close}>
              취소
            </button>
            <button type="submit" className="primary" disabled={isSending}>
              교체
            </button>
          </div>
        </form>
      )}
    </dialog>
  )
}

function OffDialog({ keyInfo: key, hasOther, onClose }: { keyInfo: TeamKey; hasOther: boolean; onClose: () => void }) {
  const { dialog, close } = useDialog()
  const { isSending, error, send } = useSend()
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="key-title">
      <h2 id="key-title">{key.name} 키 끄기</h2>
      <p className="muted policy-warn">다음 요청부터 AI 질문, MCP 도구, 모델 목록 차단. 다시 켜면 같은 키 그대로 사용.</p>
      <p className="notice warn policy-warn">{key.employee ? `${key.employee} 직원이 이 키로 쓰는 개발 도구 중지` : hasOther ? '이 키를 쓰는 곳만 중지. 같은 서비스의 다른 키는 계속 동작' : `"${key.name}" 서비스 전체 중지 (${key.team})`}</p>
      <Failure error={error} />
      <div className="actions">
        <button autoFocus onClick={close}>
          취소
        </button>
        <button
          className="primary"
          disabled={isSending}
          onClick={() =>
            void send(async () => {
              await consoleApi.switchKey(key, false)
              close()
            })
          }
        >
          끄기
        </button>
      </div>
    </dialog>
  )
}

function RevokeDialog({ keyInfo: key, hasOther, onClose }: { keyInfo: TeamKey; hasOther: boolean; onClose: () => void }) {
  const { dialog, close } = useDialog()
  const { isSending, error, send } = useSend()
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="key-title">
      <h2 id="key-title">{key.name} 키를 폐기할까요?</h2>
      <p className="muted policy-warn">
        <span className="request-id">{key.key_prefix}…</span> 키로 오는 요청을 다음 요청부터 바로 거절해요. 되돌릴 수 없어요.
      </p>
      {!hasOther && <p className="notice warn policy-warn">이 서비스에 다른 키가 없어서 서비스가 멈춰요. 계속 써야 하면 폐기 대신 교체해 주세요.</p>}
      <Failure error={error} />
      <div className="actions">
        <button autoFocus onClick={close}>
          취소
        </button>
        <button
          className="reject"
          disabled={isSending}
          onClick={() =>
            void send(async () => {
              await consoleApi.revokeKey(key)
              close()
            })
          }
        >
          폐기
        </button>
      </div>
    </dialog>
  )
}
