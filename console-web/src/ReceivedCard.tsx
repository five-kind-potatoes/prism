import { useState } from 'react'
import { nextOf } from './approvalPath'
import { consoleApi, type ReceivedException, type SecurityException } from './consoleApi'
import { Decision } from './Decision'
import { ExceptionDetail } from './ExceptionDetail'
import { today } from './format'
import { firstSendsTo, SendsToFields } from './SendsToFields'
import { itemNames, PeriodFields } from './SecurityExceptionPage'

/** 결재자가 보는 보안 예외 한 건. onDone을 주면 승인하거나 반려할 수 있다 */
export function ReceivedCard({ request: r, onDone }: { request: ReceivedException; onDone?: () => void }) {
  return (
    <>
      <ExceptionDetail request={r} drafter={r.name} place={r.team ?? undefined} />
      {onDone && <ExceptionDecision request={r} isAdmin={false} onDone={onDone} />}
    </>
  )
}

/** 결재자와, 결재가 끝난 신청을 허용하는 보안 관리자(isAdmin)가 함께 쓴다 */
export function ExceptionDecision({ request: r, isAdmin, onDone }: { request: SecurityException; isAdmin: boolean; onDone: () => void }) {
  // 시작일이 지났으면 오늘부터 허용한다
  const limit = { start: r.start_on < today() ? today() : r.start_on, end: r.end_on }
  const [period, setPeriod] = useState(limit)
  const [sendsTo, setSendsTo] = useState(firstSendsTo(r.has_internal_ai))
  return (
    <Decision
      name={`${r.name} 보안 예외`}
      about={itemNames(r)}
      problem={!r.is_requestable ? '예외 불가 검사 대상 포함' : r.is_expired ? '신청 기간 만료' : ''}
      approve={() => (isAdmin ? consoleApi.approveSecurityException(r.id, sendsTo, period) : consoleApi.approveReceivedException(r.id))}
      reject={(comment) => (isAdmin ? consoleApi.rejectSecurityException(r.id, comment) : consoleApi.rejectReceivedException(r.id, comment))}
      onDone={onDone}
    >
      {isAdmin ? (
        <>
          <PeriodFields period={period} limit={limit} onChange={setPeriod} />
          <SendsToFields value={sendsTo} hasInternalAI={r.has_internal_ai} onChange={setSendsTo} />
        </>
      ) : (
        <p>다음 차례: {nextOf(r, '보안 관리자')}</p>
      )}
    </Decision>
  )
}
