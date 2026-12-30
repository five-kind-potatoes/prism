import { useState } from 'react'
import { consoleApi, type GuardrailRecord } from './consoleApi'
import { useLoad, Waiting } from './load'
import { pageLink } from './menu'
import { Fact, Frame, Hits, useToast } from './SecurityDialog'
import { RESULTS, type Result, type SecurityRecord } from './securityExample'
import { reopenable, reopenTask, useSecurity } from './securityStore'

/** 서버에 남은 가드레일 변경. 예시 기록과 번호가 겹치지 않게 음수로 둔다 */
const guardRecord = ({ id, guardrail, summary, reason, name, created_at }: GuardrailRecord): SecurityRecord => ({
  id: -id,
  result: '가드레일 변경',
  title: `${guardrail}: ${summary}`,
  team: '가드레일',
  by: name,
  time: new Date(created_at).toLocaleString('ko-KR', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
  reason: reason ?? undefined,
})

/** 작업 기록의 보안 탭. 보안총괄에서 처리한 일이고, 고치거나 지울 수 없다 */
export function SecurityRecords({ myName }: { myName: string }) {
  const security = useSecurity()
  const changes = useLoad(consoleApi.guardrailChanges)
  const [result, setResult] = useState<Result | ''>('')
  const [open, setOpen] = useState<SecurityRecord | null>(null)
  const [toast, setMessage] = useToast()
  const shown = [...(changes.data ?? []).map(guardRecord), ...security.records].filter((record) => !result || record.result === result)
  const task = open && reopenable(security, open)
  return (
    <>
      <p className="notice info">가드레일 변경은 실제 기록, 나머지는 예시 데이터.</p>
      {(!changes.data || changes.error) && <Waiting {...changes} />}
      <section className="card">
        <div className="filters">
          <h2>
            보안 처리 <span className="muted">{shown.length}</span>
          </h2>
          <select aria-label="처리" value={result} onChange={(event) => setResult(event.target.value as Result | '')}>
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
                {shown.map((record) => (
                  <tr key={record.id}>
                    <th scope="row">
                      {record.title}
                      <span className="small muted policy-note">{record.team}</span>
                    </th>
                    <td data-label="처리">{record.result}</td>
                    <td data-label="처리자">{record.by}</td>
                    <td data-label="시각">{record.time}</td>
                    <td>
                      <button aria-label={`${record.title} ${record.result} 상세`} onClick={() => setOpen(record)}>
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
        <Frame title={open.title} note={open.task ? `${open.team} · ${open.task.time} 발생` : open.team} onClose={() => setOpen(null)}>
          <dl className="security-facts">
            <Fact name="처리" value={open.result} />
            <Fact name="처리자" value={open.by} />
            <Fact name="처리 시각" value={open.time} />
          </dl>
          {open.reason && <p>{open.result === '계정 중지' ? '중지 사유' : '사유'}: {open.reason}</p>}
          {open.task?.type === 'info' && <Hits hits={open.task.hits} />}
          {open.result === '계정 중지' && (
            <p>
              <a href={pageLink('조직/사용자관리')}>사용자관리</a>에서 다시 사용 가능.
            </p>
          )}
          {task && (
            <div className="security-actions">
              <button
                type="button"
                onClick={() => {
                  reopenTask(task, myName)
                  setOpen(null)
                  setMessage('처리할 일로 다시 열림')
                }}
              >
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
