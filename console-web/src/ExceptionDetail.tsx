import { PathProgress } from './approvalPath'
import type { MySecurityException } from './consoleApi'
import { timeLabel } from './format'
import { itemNames, periodLabel } from './SecurityExceptionPage'

/** 보안 예외 신청서의 결재칸과 내용. 신청한 사람, 결재하는 사람, 보안 관리자가 같은 것을 본다 */
export function ExceptionDetail({ request: r, drafter, place }: { request: MySecurityException; drafter: string; place?: string }) {
  const facts = [
    ['신청자', place && `${drafter} (${place})`],
    ['검사 대상', itemNames(r)],
    ['신청 기간', periodLabel(r.start_on, r.end_on)],
    ['허용 기간', r.since && periodLabel(r.since, r.through!)],
    ['중도 종료', r.stopped_at && `${r.stopped_by} · ${timeLabel(r.stopped_at)}`],
    ['사유', r.reason],
    ['반려 사유', r.comment],
  ]
  return (
    <>
      <PathProgress drafter={drafter} request={r} />
      <dl className="paper-facts">
        {facts.map(
          ([name, value]) =>
            value && (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{value}</dd>
              </div>
            ),
        )}
      </dl>
    </>
  )
}
