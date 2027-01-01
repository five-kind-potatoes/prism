import { Download } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { type ConnectedPC, consoleApi, type MyBudgetRequest, type MyUsage } from './consoleApi'
import { dayLabel, dollars, timeLabel } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { NewLimit } from './LimitChange'
import { Meter, stepOf } from './Meter'
import { SETUP_DOWNLOAD_URL, SETUP_FILENAME } from './toolSetup'

export const MY_PAGE = '내 페이지/내 정보'

/** 직원이 자기 것만 보는 화면. 콘솔 역할이 없어도 쓴다. 챗봇의 한도 신청 링크도 여기로 온다. children은 맨 위에 보인다 */
export function MyPage({ children }: { children: ReactNode }) {
  return (
    <div className="my-page">
      {children}
      <UsageCard />
      <ToolCard />
    </div>
  )
}

const loadUsage = async () => {
  const [usage, requests] = await Promise.all([consoleApi.myUsage(), consoleApi.myBudgetRequests()])
  return { usage, requests }
}

function UsageCard() {
  const loaded = useLoad(loadUsage)
  const [isOpen, setIsOpen] = useState(false)
  const { data } = loaded
  const usage = data?.usage
  const pending = data?.requests.find(({ status }) => status === 'pending')
  return (
    <section className="card">
      <div className="card-head">
        <h2>이번 달 사용량</h2>
        {usage && usage.limit_usd !== null && !pending && (
          <button className="primary" onClick={() => setIsOpen(true)}>
            한도 신청
          </button>
        )}
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && !usage && <p className="muted">소속 팀이 없어서 볼 수 있는 사용량이 없어요.</p>}
      {data && usage && (
        <>
          <Usage usage={usage} />
          <LastRequest requests={data.requests} onChange={loaded.retry} />
        </>
      )}
      {isOpen && usage && (
        <BudgetDialog
          usage={usage}
          onClose={() => {
            setIsOpen(false)
            loaded.retry()
          }}
        />
      )}
    </section>
  )
}

function Usage({ usage }: { usage: MyUsage }) {
  const used = Number(usage.used_usd)
  const limit = usage.limit_usd === null ? null : Number(usage.limit_usd)
  const percent = limit === null ? null : (usage.used_percent ?? 100)
  return (
    <>
      <div className="budget-total">
        <span className="muted">{limit === null ? '쓴 금액' : '남은 금액'}</span>
        <strong>{dollars(limit === null ? used : Math.max(limit - used, 0))}</strong>
        <span className="muted">{limit === null ? '정해진 한도가 없어요. 팀 예산 안에서 쓸 수 있어요.' : `월 한도 ${dollars(limit)} 가운데 ${dollars(used)} 사용 (${percent}%)`}</span>
        {percent !== null && <Meter percent={percent} step={stepOf(percent)} label="이번 달 한도 사용률" />}
      </div>
      {usage.services.length > 0 && (
        <ul className="my-list" aria-label="서비스별 사용량">
          {usage.services.map(({ name, used_usd, requests }) => (
            <li key={name}>
              <span>{name}</span>
              <span className="small muted">{requests.toLocaleString('ko-KR')}번</span>
              <span className="my-end">{dollars(used_usd)}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="small muted">비용을 운영하는 팀이 내는 업무용 챗봇은 여기에 들어가지 않아요.</p>
    </>
  )
}

/** 기다리는 신청이나, 마지막으로 처리된 신청 */
function LastRequest({ requests, onChange }: { requests: MyBudgetRequest[]; onChange: () => void }) {
  const { isSending, error, send } = useSend()
  const last = requests.find(({ status }) => status === 'pending') ?? requests.find(({ status }) => status !== 'canceled')
  if (!last) return null
  const title = {
    pending: `${dollars(last.amount_usd)} 올려 달라는 신청이 승인을 기다리고 있어요`,
    approved: `신청이 승인돼서 월 한도가 ${dollars(last.limit_usd ?? 0)}로 올랐어요`,
    rejected: `${dollars(last.amount_usd)} 올려 달라는 신청이 반려됐어요`,
    canceled: '',
  }[last.status]
  return (
    <div className="my-request">
      <div>
        <h3>{title}</h3>
        <p className="muted small">{timeLabel(last.closed_at ?? last.created_at)}</p>
        <p>{last.status === 'rejected' ? last.comment : last.reason}</p>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
      </div>
      {last.status === 'pending' && (
        <button
          disabled={isSending}
          onClick={() =>
            void send(async () => {
              await consoleApi.cancelBudgetRequest(last.id).finally(onChange) // 그사이 처리됐어도 새 상태를 보여 준다
            })
          }
        >
          신청 취소
        </button>
      )}
    </div>
  )
}

export function BudgetDialog({ usage, onClose }: { usage: MyUsage; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [amount, setAmount] = useState('')
  const [title, setTitle] = useState('')
  const [reason, setReason] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const isNew = usage.limit_usd === null // 한도가 없으면 신청한 금액이 새 월 한도가 된다
  const limit = Number(usage.limit_usd)
  const isValid = /^\d{1,7}(\.\d{1,2})?$/.test(amount) && Number(amount) > 0
  function save(event: FormEvent) {
    event.preventDefault()
    void send(async () => {
      await consoleApi.sendBudgetRequest(amount, title.trim(), reason.trim())
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="request-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="request-title">한도 신청</h2>
        <label>
          제목
          <input autoFocus required maxLength={100} value={title} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <label>
          {isNew ? '필요한 월 한도 (달러)' : '더 필요한 금액 (달러)'}
          <input
            required
            inputMode="decimal"
            placeholder="5"
            aria-invalid={amount !== '' && !isValid}
            aria-describedby="request-help"
            value={amount}
            onChange={(event) => setAmount(event.target.value.trim())}
          />
          <span id="request-help" className={`small ${amount === '' || isValid ? 'muted' : 'over'}`}>
            {isValid && isNew ? (
              <NewLimit amount={Number(amount)} used={Number(usage.used_usd)} />
            ) : isValid ? (
              `승인되면 월 한도가 ${dollars(limit)}에서 ${dollars(limit + Number(amount))}로 올라요.`
            ) : amount === '' && isNew ? (
              '현재 한도 없음'
            ) : amount === '' ? (
              `지금 월 한도는 ${dollars(limit)}예요.`
            ) : (
              '0보다 큰 금액을 소수 둘째 자리까지 적어 주세요.'
            )}
          </span>
        </label>
        <label>
          이유
          <textarea required maxLength={500} rows={3} placeholder="어떤 일에 필요한지 적어 주세요" value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
        <p className="small muted">팀장이나 예산 담당자가 승인해요. 올라간 한도는 다음 달에도 이어지고, 팀 예산이 끝나면 한도가 남아도 쓸 수 없어요.</p>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary" disabled={isSending || !isValid || !title.trim() || !reason.trim()}>
            신청하기
          </button>
        </div>
      </form>
    </dialog>
  )
}

const loadTools = async () => {
  const [who, pcs] = await Promise.all([consoleApi.connector(), consoleApi.myPCs()])
  return { who, pcs }
}

/** 개발 도구 연결. 프로그램을 내려받고, 연결한 PC를 보고 끊는다 */
function ToolCard() {
  const loaded = useLoad(loadTools)
  const [picked, setPicked] = useState<ConnectedPC | null>(null)
  const { data } = loaded
  return (
    <section className="card">
      <div className="card-head">
        <h2>Claude Code와 Codex</h2>
        {data?.who.is_allowed && (
          <a className="button" href={SETUP_DOWNLOAD_URL} download={SETUP_FILENAME}>
            <Download size={16} aria-hidden /> 연결 프로그램 (Windows)
          </a>
        )}
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data && !data.who.is_allowed && (
        <p className="muted">{data.who.team ? '소속 팀은 아직 개발 도구를 로그인으로 쓸 수 없어요. 필요하면 관리자에게 문의해 주세요.' : '소속 팀이 없어서 개발 도구를 로그인으로 쓸 수 없어요.'}</p>
      )}
      {data?.who.is_allowed && (
        <ol className="my-steps">
          <li>연결 프로그램을 내려받아 실행해요.</li>
          <li>회사 계정으로 로그인을 누르고, 열린 화면에서 연결을 눌러요.</li>
          <li>새 터미널에서 평소처럼 claude나 codex를 실행해요.</li>
        </ol>
      )}
      {data && (data.who.is_allowed || data.pcs.length > 0) && (
        <>
          <h3>연결된 PC</h3>
          {data.pcs.length === 0 ? (
            <p className="muted">아직 연결된 PC가 없어요.</p>
          ) : (
            <ul className="my-list">
              {data.pcs.map((pc) => (
                <li key={pc.id}>
                  <div>
                    {pc.device_name}
                    <p className="small muted">
                      마지막 사용 {timeLabel(pc.last_used_at)} · {dayLabel(pc.expires_at)}까지 로그인
                    </p>
                  </div>
                  <button className="my-end" aria-label={`${pc.device_name} 연결 끊기`} onClick={() => setPicked(pc)}>
                    끊기
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {picked && (
        <DisconnectDialog
          pc={picked}
          onClose={() => {
            setPicked(null)
            loaded.retry()
          }}
        />
      )}
    </section>
  )
}

function DisconnectDialog({ pc, onClose }: { pc: ConnectedPC; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { isSending, error, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="disconnect-title">
      <h2 id="disconnect-title">{pc.device_name} 연결을 끊을까요?</h2>
      <p className="muted">이 PC의 Claude Code와 Codex가 다음 요청부터 막혀요. 다시 쓰려면 그 PC에서 다시 로그인해야 해요.</p>
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      <div className="actions">
        <button autoFocus onClick={() => dialog.current?.close()}>
          취소
        </button>
        <button
          className="primary reject"
          disabled={isSending}
          onClick={() =>
            void send(async () => {
              await consoleApi.disconnectPC(pc.id)
              dialog.current?.close()
            })
          }
        >
          끊기
        </button>
      </div>
    </dialog>
  )
}
