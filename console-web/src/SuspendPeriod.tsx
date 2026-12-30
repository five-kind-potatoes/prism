import { type ReactNode, useState } from 'react'
import { addDays, dayLabel, today } from './format'

/** 계정을 중지할 날수. 오늘도 하루로 센다 */
const SUSPEND_DAYS = [3, 7, 30]

/** 계정을 언제까지 중지할지 고르는 칸. through는 마지막 날이고, 직접 풀 때까지면 null이다 */
export function useSuspendPeriod(account?: { is_active: boolean; suspended_through: string | null }): { through: string | null; fields: ReactNode } {
  const [period, setPeriod] = useState(account?.suspended_through ? 'date' : account && !account.is_active ? 'open' : '7')
  const [picked, setPicked] = useState(account?.suspended_through ?? '')
  const through = period === 'open' ? null : period === 'date' ? picked : addDays(today(), Number(period) - 1)
  return {
    through,
    fields: (
      <>
        <label>
          기간
          <select value={period} onChange={(event) => setPeriod(event.target.value)}>
            {SUSPEND_DAYS.map((days) => (
              <option key={days} value={days}>
                {days}일
              </option>
            ))}
            <option value="date">종료일 지정</option>
            <option value="open">직접 풀 때까지</option>
          </select>
        </label>
        {period === 'date' && (
          <label>
            종료일
            <input type="date" required min={today()} value={picked} onChange={(event) => setPicked(event.target.value)} />
          </label>
        )}
        <p className="notice warn">
          현재 로그인 즉시 종료.
          {through && ` ${dayLabel(through)}까지 중지, ${dayLabel(addDays(through, 1))}부터 사용 가능.`}
        </p>
      </>
    ),
  }
}
