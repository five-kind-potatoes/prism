import { useState } from 'react'
import type { Org } from './budgetMath'
import { consoleApi, type MoveTarget } from './consoleApi'
import { dollars } from './format'
import { Failure } from './PolicyDialogs'
import { Dialog } from './GuardDialogs'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { TeamButton } from './TeamPicker'

/** 전사 정책이 정한 범위 안에서 예산을 보내거나 받는다. 두 조직의 금액이 함께 바뀌어 합계는 그대로다 */
export function BudgetMoveDialog({ org, orgs, onClose }: { org: Org; orgs: Org[]; onClose: () => void }) {
  const loaded = useLoad(() => consoleApi.budgetTargets(org.id))
  const [isSending, setIsSending] = useState(!org.team.closed_at)
  const [otherId, setOtherId] = useState<number | null>(null)
  const [amount, setAmount] = useState('')
  const [why, setWhy] = useState('')
  const sending = useSend()
  const targets = (loaded.data ?? []).filter((t) => !isSending || t.can_receive)
  const other = targets.find(({ id }) => id === otherId)
  const me: MoveTarget = { id: org.id, name: org.name, parent_id: org.parent_id, can_receive: true, monthly_budget_usd: org.team.monthly_budget_usd }
  const [from, to] = isSending ? [me, other] : [other, me]
  const usd = /^\d{1,7}(\.\d{1,6})?$/.test(amount) ? Number(amount) : 0
  /** 옮긴 뒤 이번 달에 쓴 금액보다 적어지면 그 조직은 바로 막힐 수 있다 */
  const used = from ? Number(orgs.find(({ id }) => id === from.id)?.usage.used_usd ?? 0) : 0
  const left = from ? Number(from.monthly_budget_usd) - usd : 0
  const check = () => {
    if (!from || !to) return `${isSending ? '받는' : '보내는'} 조직 선택 필요`
    if (!usd) return '이동 금액은 0보다 큰 달러로 입력 필요'
    if (left < 0) return `보낼 수 있는 금액은 ${dollars(from.monthly_budget_usd)}까지`
    return why.trim() ? '' : '사유 입력 필요'
  }
  return (
    <Dialog title={`${org.name} 예산 이동`} onClose={onClose}>
      {!loaded.data || loaded.error ? (
        <Waiting {...loaded} />
      ) : loaded.data.length === 0 ? (
        <p className="muted">이동할 수 있는 조직 없음</p>
      ) : (
        <form
          className="rail-form"
          onSubmit={(event) => {
            event.preventDefault()
            const problem = check()
            if (problem) return sending.setError(problem)
            void sending.send(async () => {
              await consoleApi.moveBudget(from!.id, to!.id, amount, why.trim())
              onClose()
            })
          }}
          onChange={() => sending.setError('')}
        >
          <div className="co-pick" role="radiogroup" aria-label="이동 방향">
            {[true, false].map((value) => (
              <label key={String(value)}>
                <input
                  type="radio"
                  name="move"
                  checked={isSending === value}
                  disabled={value === false && !!org.team.closed_at}
                  onChange={() => {
                    setIsSending(value)
                    setOtherId(null)
                  }}
                />
                <b>{value ? '보내기' : '받기'}</b>
              </label>
            ))}
          </div>
          <div className="co-field">
            <span>{isSending ? '받는 조직' : '보내는 조직'}</span>
            <TeamButton
              label={isSending ? '받는 조직' : '보내는 조직'}
              all="조직 선택"
              // 범위 밖의 위 조직은 목록에 없어 맨 위에 둔다
              teams={targets.map((team) => ({ ...team, parent_id: targets.some(({ id }) => id === team.parent_id) ? team.parent_id : null }))}
              picked={other ? { name: other.name, names: [other.name] } : null}
              onPick={(_, id) => {
                setOtherId(id)
                sending.setError('')
              }}
            />
          </div>
          <label>
            이동 금액 (달러)
            <input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value.trim())} />
          </label>
          <label>
            사유
            <input maxLength={100} value={why} onChange={(event) => setWhy(event.target.value)} />
          </label>
          <ul className="pol-rows">
            {[from, to].map((team, i) => (
              <li key={i}>
                <span>{team?.name ?? (i ? '받는 조직' : '보내는 조직')}</span>
                <b>{team ? `${dollars(team.monthly_budget_usd)} → ${dollars(Math.max(0, Number(team.monthly_budget_usd) + (i ? usd : -usd)))}` : '-'}</b>
              </li>
            ))}
          </ul>
          {from && usd > 0 && left >= 0 && left < used && <p className="notice warn small">{`${from.name} 이번 달 사용액 ${dollars(used)}보다 적어짐`}</p>}
          <Failure error={sending.error} />
          <div className="security-actions">
            <button type="button" onClick={onClose}>
              취소
            </button>
            <button className="primary" disabled={sending.isSending}>
              이동
            </button>
          </div>
        </form>
      )}
    </Dialog>
  )
}
