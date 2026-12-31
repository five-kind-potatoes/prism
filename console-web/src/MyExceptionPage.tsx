import { consoleApi } from './consoleApi'
import { useLoad } from './load'
import { pageLink } from './menu'
import { MyExceptionCard } from './MyExceptionCard'
import { ReceivedCard } from './ReceivedCard'

export const MY_EXCEPTION_PAGE = '보안 예외 신청/보안 예외 신청'
export const RECEIVED_LINK = `${pageLink(MY_EXCEPTION_PAGE)}/received`

/** 모든 직원이 쓰는 보안 예외 신청 화면. 내가 신청하는 탭과, 결재자로 지정된 신청을 처리하는 탭이 있다. 고른 탭은 주소에 적혀 새로고침해도 그대로다 */
export function MyExceptionPage({ myName, isReceived }: { myName: string; isReceived: boolean }) {
  const received = useLoad(consoleApi.receivedExceptions)
  const waiting = received.data?.filter((r) => r.is_my_turn).length ?? 0
  return (
    <>
      <div className="tabs action-tabs" role="group" aria-label="화면 고르기">
        <button aria-pressed={!isReceived} onClick={() => (location.hash = pageLink(MY_EXCEPTION_PAGE))}>
          내 신청
        </button>
        <button aria-pressed={isReceived} onClick={() => (location.hash = RECEIVED_LINK)}>
          받은 결재 {waiting > 0 && <span className="count">{waiting}</span>}
        </button>
      </div>
      <div className="my-page">{isReceived ? <ReceivedCard loaded={received} /> : <MyExceptionCard myName={myName} />}</div>
    </>
  )
}
