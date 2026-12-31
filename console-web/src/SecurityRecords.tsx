import { useState } from 'react'
import { consoleApi, type GuardrailRecord, type SecurityReview } from './consoleApi'
import { dayLabel, timeLabel } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can, isAdmin } from './login'
import { pageLink } from './menu'
import { Fact, Frame, Hits, useToast, whereLabel } from './SecurityDialog'

const RESULTS = ['확인 완료', '개인정보 맞음', '개인정보 아님', '계정 중지', '꺼진 상태 유지', '다시 열기', '가드레일 변경'] as const
/** 보안총괄에서 처리한 일이나 가드레일을 바꾼 일. review는 보안총괄에서 처리한 일에만 있다 */
type Row = { key: string; result: (typeof RESULTS)[number]; title: string; place: string; by: string; at: string; reason: string | null; review?: SecurityReview }

const reviewRow = (review: SecurityReview): Row => ({
  key: `review-${review.id}`,
  result: review.result,
  title: review.task.title,
  place: review.task.place,
  by: review.name,
  at: review.created_at,
  reason: review.reason,
  review,
})
const guardRow = ({ id, guardrail, summary, reason, name, created_at }: GuardrailRecord): Row => ({
  key: `guard-${id}`,
  result: '가드레일 변경',
  title: `${guardrail}: ${summary}`,
  place: '가드레일',
  by: name,
  at: created_at,
  reason,
})
async function loadRows(): Promise<Row[]> {
  const [reviews, changes] = await Promise.all([consoleApi.securityReviews(), consoleApi.guardrailChanges()])
  return [...reviews.map(reviewRow), ...changes.map(guardRow)].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
}

/** 작업 기록의 보안 탭. 보안총괄에서 처리한 일과 가드레일을 바꾼 일이고, 고치거나 지울 수 없다 */
export function SecurityRecords() {
  const loaded = useLoad(loadRows)
  const [result, setResult] = useState('')
  const [open, setOpen] = useState<Row | null>(null)
  const [toast, setMessage] = useToast()
  const { isSending, error, setError, send } = useSend()
  if (!loaded.data) return <Waiting {...loaded} />
  const shown = loaded.data.filter((row) => !result || row.result === result)
  const review = open?.review
  function reopen(id: number) {
    void send(async () => {
      await consoleApi.reopenSecurityReview(id)
      setOpen(null)
      setMessage('처리할 일로 다시 열림')
      loaded.retry()
    })
  }
  return (
    <>
      {loaded.error && <Waiting {...loaded} />}
      <section className="card">
        <div className="filters">
          <h2>
            보안 처리 <span className="muted">{shown.length}</span>
          </h2>
          <select aria-label="처리" value={result} onChange={(event) => setResult(event.target.value)}>
            <option value="">전체 처리</option>
            {RESULTS.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </div>
        {shown.length === 0 ? (
          <p className="muted home-empty">기록 없음</p>
        ) : (
          <div className="security-records" tabIndex={0} role="group" aria-label="보안 처리 목록">
            <table className="usage-table">
              <thead>
                <tr className="small muted">
                  <th>내용</th>
                  <th>처리</th>
                  <th>처리자</th>
                  <th>시각</th>
                  <th aria-label="상세" />
                </tr>
              </thead>
              <tbody>
                {shown.map((row) => (
                  <tr key={row.key}>
                    <th scope="row">
                      {row.title}
                      <span className="small muted policy-note">{row.place}</span>
                    </th>
                    <td data-label="처리">{row.result}</td>
                    <td data-label="처리자">{row.by}</td>
                    <td data-label="시각">{timeLabel(row.at)}</td>
                    <td>
                      <button aria-label={`${row.title} ${row.result} 상세`} onClick={() => setOpen(row)}>
                        상세
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {open && (
        <Frame
          title={open.title}
          note={review ? whereLabel(review.task) : open.place}
          onClose={() => {
            setOpen(null)
            setError('')
          }}
        >
          <dl className="security-facts">
            <Fact name="처리" value={open.result} />
            <Fact name="처리자" value={open.by} />
            <Fact name="처리 시각" value={timeLabel(open.at)} />
          </dl>
          {open.result === '계정 중지' && <p>중지 기간: {review?.suspended_through ? `${dayLabel(review.suspended_through)}까지` : '직접 풀 때까지'}</p>}
          {open.reason && (
            <p>
              {open.result === '계정 중지' ? '중지 사유' : '사유'}: {open.reason}
            </p>
          )}
          {review?.task.type === 'info' && <Hits hits={review.task.hits} />}
          {open.result === '계정 중지' && (
            <p>
              {isAdmin() ? <a href={pageLink('조직/사용자관리')}>사용자관리</a> : '전체 관리자가 사용자관리'}에서 중지 해제 가능.
            </p>
          )}
          {error && (
            <p role="alert" className="notice danger">
              {error}
            </p>
          )}
          {review?.can_reopen && can('security.edit') && (
            <div className="security-actions">
              <button type="button" disabled={isSending} onClick={() => reopen(review.id)}>
                다시 열기
              </button>
            </div>
          )}
        </Frame>
      )}
      {toast}
    </>
  )
}
