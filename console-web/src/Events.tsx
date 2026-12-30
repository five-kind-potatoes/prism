import { Bell, Check, ChevronRight, CircleAlert, Gauge, TrendingUp } from 'lucide-react'
import { useRef, useState } from 'react'
import { type HomeEvent, type HomeEvents, homeApi } from './api'
import { nearDay, timeLabel, won } from './format'
import { type Loading, Waiting } from './load'
import { pageLink } from './menu'
import { Rows } from './Rows'
import type { Login } from './tempLogin'

type Props = { login: Login; events: Loading<HomeEvents> }

/** 어느 화면에서나 새로 생긴 일을 볼 수 있는 알림 버튼. */
export function EventBell({ login, events }: Props) {
  const panel = useRef<HTMLDivElement>(null)
  const count = events.data?.events.length ?? 0
  return (
    <>
      <button className="icon bell" popoverTarget="events-panel" aria-label={count > 0 ? `알림, 새로 생긴 일 ${count}건` : '알림'}>
        <Bell size={18} aria-hidden />
        {count > 0 && <span aria-hidden>{count > 9 ? '9+' : count}</span>}
      </button>
      {/* 바깥을 누르거나 Esc를 누르면 브라우저가 닫는다 */}
      <div
        ref={panel}
        id="events-panel"
        className="panel"
        popover="auto"
        onClick={(event) => (event.target as HTMLElement).closest('a') && panel.current?.hidePopover()}
      >
        <EventList login={login} events={events} />
      </div>
    </>
  )
}

/** 마지막으로 확인한 뒤에 생긴 일. 확인을 누르면 비워지고 그 뒤에 생긴 일만 다시 나온다. */
export function EventList({ login, events: { data, error: loadError, retry } }: Props) {
  const [error, setError] = useState('')
  const [isSending, setIsSending] = useState(false)
  const title = useRef<HTMLHeadingElement>(null)
  if (!data || loadError) {
    return (
      <div className="events">
        <h2>새로 생긴 일</h2>
        <Waiting error={loadError} retry={retry} />
      </div>
    )
  }
  const { since, until, events } = data
  const from = timeLabel(since).replace(' 00:00', '부터').replace(/\d$/, '$& 뒤로')

  function check() {
    setError('')
    setIsSending(true)
    homeApi(login.id)
      .checkEvents(until)
      .then(
        () => {
          retry()
          title.current?.focus() // 누른 버튼이 사라지므로 제목으로 초점을 옮긴다
        },
        (reason: Error) => setError(reason.message),
      )
      .finally(() => setIsSending(false))
  }

  return (
    <div className="events">
      <h2 ref={title} tabIndex={-1}>
        새로 생긴 일 <span className="count">{events.length}</span>
      </h2>
      <p className="muted">{`${from} ${events.length === 0 ? '새로 생긴 일이 없어요.' : '생긴 일이에요.'}`}</p>
      {events.length > 0 && (
        <>
          {/* 접힌 일을 보지 않고 확인하지 않게, 모두 편 뒤에 버튼이 나온다 */}
          <Rows
            items={events}
            unit="건"
            footer={
              <>
                {error && (
                  <p role="alert" className="notice danger">
                    {error}
                  </p>
                )}
                <button className="more" disabled={isSending} onClick={check}>
                  <Check size={16} aria-hidden /> {events.length > 1 && `${events.length}건 `}모두 확인했어요
                </button>
              </>
            }
          >
            {(event) => {
              const { icon: Icon, color, title, text, time, href } = describe(event, login.role === 'admin')
              const Row = href ? 'a' : 'div'
              return (
                <li key={`${event.kind}-${event.at}-${title}`}>
                  <Row className="task" href={href}>
                    <span className={`task-icon ${color}`}>
                      <Icon size={18} aria-hidden />
                    </span>
                    <span>
                      <span>{title}</span>
                      <span className="small muted">{text}</span>
                      <span className="small muted">{time}</span>
                    </span>
                    {href && <ChevronRight size={16} aria-hidden />}
                  </Row>
                </li>
              )
            }}
          </Rows>
        </>
      )}
    </div>
  )
}

const times = (count: number) => `${count.toLocaleString('ko-KR')}번`

/** 종류마다 그림, 제목, 설명, 누르면 열리는 화면. 오류통계(A8-16) 같은 화면이 생기면 모델 오류도 그쪽으로 잇는다. */
function describe(event: HomeEvent, isAdmin: boolean) {
  switch (event.kind) {
    case 'model_error': {
      const { count, fallback_count: covered } = event
      const failed = count - covered
      return {
        icon: CircleAlert,
        color: failed > 0 ? 'over' : '',
        title: `${event.model}에서 오류가 ${times(count)} 났어요`,
        text: [covered > 0 && `${times(covered)}은 예비 모델이 대신 답했어요`, failed > 0 && `${times(failed)}은 직원이 답을 받지 못했어요`].filter(Boolean).join(' · '),
        time: `마지막 ${timeLabel(event.at)}`,
      }
    }
    case 'limit_reached': {
      const over = event.used_krw - event.monthly_limit_krw
      return {
        icon: Gauge,
        color: `step-text-${event.limit_step}`,
        title: `${event.organization_name}에서 월 한도${event.limit_step === 100 ? '를 모두' : `의 ${event.limit_step}%를`} 썼어요`,
        text: `지금까지 ${won(event.used_krw)} / ${won(event.monthly_limit_krw)}${over > 0 ? ` · ${won(over)} 넘었어요` : ''}`,
        time: timeLabel(event.at),
        href: pageLink('예산/예산 배분', event.organization_id),
      }
    }
    case 'spending_spike':
      return {
        icon: TrendingUp,
        color: '',
        title: `${nearDay(event.day)} ${isAdmin ? '회사 전체' : '우리 팀'}에서 평소의 ${(event.used_krw / event.average_krw).toFixed(1)}배를 썼어요`,
        text: `${won(event.used_krw)} 사용 · 평소 하루 ${won(event.average_krw)}`,
        time: nearDay(event.day),
      }
  }
}
