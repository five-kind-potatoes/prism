import { useState } from 'react'
import { BlockedDialog, useToast } from './SecurityDialog'
import type { BlockedUser } from './securityExample'
import { releaseUser, useSecurity } from './securityStore'

export const BLOCKED_PAGE = '보안/차단된 사용자'

/** 보안총괄에서 차단한 사람. 해제는 여기서만 한다 */
export function BlockedUsersPage({ myName }: { myName: string }) {
  const { blocked } = useSecurity()
  const [person, setPerson] = useState<BlockedUser | null>(null)
  const [toast, setMessage] = useToast()
  return (
    <>
      <p className="notice info">예시 데이터. 서버 미연결.</p>
      <section className="card">
        <h2>
          차단된 사용자 <span className="muted">{blocked.length}</span>
        </h2>
        {blocked.length === 0 ? (
          <p className="muted home-empty">차단된 사용자 없음</p>
        ) : (
          <div className="security-records" tabIndex={0} role="group" aria-label="차단된 사용자 목록">
            <table className="usage-table">
              <thead>
                <tr className="small muted">
                  <th>이름</th>
                  <th>차단 사유</th>
                  <th>차단한 날</th>
                  <th aria-label="해제" />
                </tr>
              </thead>
              <tbody>
                {blocked.map((one) => (
                  <tr key={one.id}>
                    <th scope="row">
                      {one.user}
                      <span className="small muted policy-note">{one.team}</span>
                    </th>
                    <td data-label="차단 사유">{one.reason}</td>
                    <td data-label="차단한 날">{one.since}</td>
                    <td>
                      <button aria-label={`${one.user} 차단 해제`} onClick={() => setPerson(one)}>
                        차단 해제
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {person && (
        <BlockedDialog
          blocked={person}
          onClose={() => setPerson(null)}
          onRelease={() => {
            releaseUser(person, myName)
            setMessage('차단 해제 · 작업 기록에 저장')
            setPerson(null)
          }}
        />
      )}
      {toast}
    </>
  )
}
