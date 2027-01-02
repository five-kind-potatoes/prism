import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { EMPLOYEE_SERVICE, type Left } from './budgetMath'
import { type Alias, consoleApi, type Service, type Team } from './consoleApi'
import { dollars } from './format'
import { useSend } from './KeyPage'
import { isAdmin } from './login'

export const ON_LIMIT: Record<Team['on_limit'], [label: string, note: string]> = {
  block: ['차단', '예산을 다 쓰면 다음 달까지 요청을 거절해요.'],
  downgrade: ['저비용 모델로 전환', '예산의 80%부터 저비용 모델이 답하고, 다 쓰면 요청을 거절해요.'],
  notify: ['알림만', '예산을 다 써도 요청을 막지 않아요. 비용이 예산을 넘을 수 있어요.'],
}

const PAYER: Record<Service['billed_to'], [label: string, note: string]> = {
  owner_team: ['운영하는 팀', '누가 질문해도 이 서비스를 운영하는 팀의 예산에서 나가요.'],
  user_team: ['질문한 직원의 팀', '질문한 직원이 속한 팀의 예산에서 나가고, 직원 한도에도 들어가요. 사번이 없거나 직원 명단에 없는 사람의 요청은 거절해요. 서버가 로그인을 확인하고 사번을 넣는 서비스에만 켜세요.'],
}
/** 위에 있는 예산이 얼마나 남았는지. 이 금액만 올려서는 더 쓸 수 없다는 것을 정하기 전에 알려준다 */
const AboveNote = ({ above }: { above: Left }) =>
  above && (
    <p className="notice small budget-above">
      {above.usd > 0 ? `위에 있는 ${above.by}이 ${dollars(above.usd)} 남았어요. 여기서 더 크게 정해도 그만큼만 더 쓸 수 있어요.` : `위에 있는 ${above.by}을 이미 다 썼어요. 그 예산을 올려야 다시 쓸 수 있어요.`}
    </p>
  )

const BUDGET_PATTERN = /^\d{1,7}(\.\d{1,6})?$/

export function ServiceLimitDialog({ service, above, onClose }: { service: Service; above: Left; onClose: () => void }) {
  const [billedTo, setBilledTo] = useState(service.billed_to)
  return (
    <LimitForm
      title={`${service.name} 한도`}
      first={service.monthly_limit_usd}
      empty="한도 없음"
      hint={`비워 두면 팀 예산만 확인해요. 이번 달에 이미 ${dollars(service.used_usd)}를 썼어요.`}
      note="저장하면 다음 요청부터 바로 적용돼요. 한도를 다 쓰면 다음 달까지 이 서비스의 요청만 거절해요."
      above={above}
      onSave={async (limit) => {
        if (billedTo !== service.billed_to) await consoleApi.setBilling(service, billedTo)
        await consoleApi.setServiceLimit(service, limit)
      }}
      onClose={onClose}
    >
      {isAdmin() && service.name !== EMPLOYEE_SERVICE && (
        <label>
          비용을 낼 팀
          <select value={billedTo} onChange={(event) => setBilledTo(event.target.value as Service['billed_to'])}>
            {Object.entries(PAYER).map(([value, [label]]) => (
              <option key={value} value={value}>
                {value === 'owner_team' ? `${label} (${service.team})` : label}
              </option>
            ))}
          </select>
          <span className="small muted">{PAYER[billedTo][1]}</span>
        </label>
      )}
    </LimitForm>
  )
}

/** 월 한도 하나를 정하는 창. 비워 두면 null을 보낸다 */
export function LimitForm({ title, what = '월 한도', first, empty, hint, note, suggest, above, needsReason = false, onSave, onClose, children }: { title: string; what?: string; first: string | null; empty: string; hint: string; note: string; suggest?: { usd: number; why: string }; above: Left; /** 연동으로 받은 값이라 고치는 사유를 받는다 */ needsReason?: boolean; onSave: (limit: string | null, reason?: string) => Promise<unknown>; onClose: () => void; children?: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [limit, setLimit] = useState(first === null ? '' : String(Number(first)))
  const [why, setWhy] = useState('')
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    if (limit && (!BUDGET_PATTERN.test(limit) || Number(limit) > 1_000_000)) return setError('0부터 1,000,000 사이의 달러로 입력해 주세요')
    if (needsReason && !why.trim()) return setError('사유를 입력해 주세요')
    void send(async () => {
      await onSave(limit || null, needsReason ? why.trim() : undefined)
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="amount-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="amount-title">{title}</h2>
        <label>
          {what} (달러)
          <input autoFocus inputMode="decimal" value={limit} placeholder={empty} onChange={(event) => setLimit(event.target.value.trim())} />
          <span className="small muted">{hint}</span>
        </label>
        {suggest && (
          <div className="row small budget-suggest">
            <span>
              추천 <b>{dollars(suggest.usd)}</b>
              <span className="muted policy-note">{suggest.why}</span>
            </span>
            <button type="button" onClick={() => (setLimit(String(suggest.usd)), setError(''))}>
              추천 금액 넣기
            </button>
          </div>
        )}
        {children}
        {needsReason && (
          <label>
            사유
            <input required maxLength={100} value={why} onChange={(event) => setWhy(event.target.value)} />
            <span className="small muted">재무 시스템에서 받은 예산을 고치는 거라 사유를 남겨요.</span>
          </label>
        )}
        <AboveNote above={above} />
        <p className="small muted">{note}</p>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary" disabled={isSending}>
            저장
          </button>
        </div>
      </form>
    </dialog>
  )
}

export function TeamLimitDialog({ team, aliases, above, onClose }: { team: Team; aliases: Alias[]; above: Left; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [budget, setBudget] = useState(String(Number(team.monthly_budget_usd)))
  const [onLimit, setOnLimit] = useState(team.on_limit)
  const [alias, setAlias] = useState(team.low_cost_alias ?? '')
  const [requests, setRequests] = useState(String(team.requests_per_minute))
  const [tokens, setTokens] = useState(String(team.tokens_per_minute))
  const isLocked = team.is_budget_locked
  const [why, setWhy] = useState('')
  const needsReason = !isLocked && team.budget_synced_at !== null && Number(budget) !== Number(team.monthly_budget_usd)
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  function save(event: FormEvent) {
    event.preventDefault()
    if (!isLocked && (!BUDGET_PATTERN.test(budget) || Number(budget) > 1_000_000)) return setError('월 예산은 0부터 1,000,000 사이의 달러로 입력해 주세요')
    if (onLimit === 'downgrade' && !alias) return setError('전환할 저비용 모델 별칭을 골라 주세요')
    if (![requests, tokens].every((n) => /^[1-9]\d{0,9}$/.test(n) && Number(n) < 2 ** 31)) return setError('분당 한도는 1 이상의 정수로 입력해 주세요')
    if (needsReason && !why.trim()) return setError('사유를 입력해 주세요')
    void send(async () => {
      await consoleApi.setTeamLimits(team.id, {
        ...(!isLocked && { monthly_budget_usd: budget }),
        ...(needsReason && { reason: why.trim() }),
        on_limit: onLimit,
        ...(onLimit === 'downgrade' && { low_cost_alias: alias }),
        requests_per_minute: Number(requests),
        tokens_per_minute: Number(tokens),
      })
      dialog.current?.close()
    })
  }
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="limit-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="limit-title">{team.name} {isLocked ? '설정' : '예산과 한도'}</h2>
        {!isLocked && (
          <label>
            월 예산 (달러)
            <input autoFocus inputMode="decimal" value={budget} onChange={(event) => setBudget(event.target.value.trim())} />
          </label>
        )}
        {needsReason && (
          <label>
            사유
            <input required maxLength={100} value={why} onChange={(event) => setWhy(event.target.value)} />
            <span className="small muted">재무 시스템에서 받은 예산을 고치는 거라 사유를 남겨요.</span>
          </label>
        )}
        <label>
          예산을 다 쓰면
          <select value={onLimit} onChange={(event) => setOnLimit(event.target.value as Team['on_limit'])}>
            {Object.entries(ON_LIMIT).map(([value, [label]]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <span className="small muted">{ON_LIMIT[onLimit][1]}</span>
        </label>
        {onLimit === 'downgrade' && (
          <label>
            저비용 모델 별칭
            <select value={alias} onChange={(event) => setAlias(event.target.value)}>
              <option value="">선택</option>
              {aliases.map((a) => (
                <option key={a.alias} value={a.alias}>
                  {a.alias} ({a.model})
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="policy-pair">
          <label>
            분당 요청 수
            <input inputMode="numeric" value={requests} onChange={(event) => setRequests(event.target.value.trim())} />
          </label>
          <label>
            분당 토큰 수
            <input inputMode="numeric" value={tokens} onChange={(event) => setTokens(event.target.value.trim())} />
          </label>
        </div>
        {!isLocked && <AboveNote above={above} />}
        <p className="small muted">분당 한도는 팀의 모든 서비스가 함께 써요. 저장하면 다음 요청부터 바로 적용돼요.</p>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary" disabled={isSending}>
            저장
          </button>
        </div>
      </form>
    </dialog>
  )
}
