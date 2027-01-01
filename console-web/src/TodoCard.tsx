import { APPROVAL_PAGE, type Inbox, waitingRows } from './ApprovalPage'
import { KindTag, nameOf } from './ApprovalTable'
import { nearDay } from './format'
import { type Loading, Waiting } from './load'
import { pageLink } from './menu'

/** 내 정보에 보이는 건수. 나머지는 전자결재에서 본다 */
const SHOWN = 5

/** 내가 결재할 차례인 신청. 전자결재의 결재대기와 같고, 누르면 거기서 그 신청이 열린다 */
export function TodoCard({ inbox }: { inbox: Loading<Inbox> }) {
  const rows = inbox.data && waitingRows(inbox.data)
  return (
    <section className="card todo-card">
      <div className="card-head">
        <h2>처리할 일 {rows && rows.length > 0 && <span className="muted">결재대기 {rows.length}건</span>}</h2>
        {rows && rows.length > 0 && (
          <a className="button" href={pageLink(APPROVAL_PAGE)}>
            전체 보기
          </a>
        )}
      </div>
      {(!rows || inbox.error) && <Waiting {...inbox} />}
      {rows?.length === 0 && <p className="muted">처리할 일 없음</p>}
      {rows && rows.length > 0 && (
        <ul className="rows">
          {rows.slice(0, SHOWN).map((r) => (
            <li key={r.key}>
              <a href={pageLink(APPROVAL_PAGE, r.key)}>
                <KindTag kind={r.kind} />
                <b className="one-line">{nameOf(r)}</b>
                <span>
                  {r.name} <span className="small muted">{r.team}</span>
                </span>
                <span className="muted">{nearDay(r.at)}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
