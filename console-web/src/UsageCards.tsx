import { ArrowDownRight, ArrowUpRight, ClipboardCheck, Coins, type LucideIcon, MessagesSquare, Wallet } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import type { Gateway, GatewayDay, HomeBudget } from './api'
import { dayLabel, shortNumber, won } from './format'
import { Meter } from './Meter'

/** 그 전 7일의 질문이 이보다 적으면 조금만 달라져도 크게 바뀐 것처럼 보여서 비교하지 않는다. */
const ENOUGH = 20
const FAILED = '불러오지 못했어요'
const questions = (count: number) => `${count.toLocaleString('ko-KR')}건`

type NumberCardsProps = {
  gateway: Gateway | null
  gatewayError: string
  budget: HomeBudget | null
  budgetError: string
  taskNote: string
  taskCount: number | null
}

/** 맨 위 핵심 숫자. 아직 못 불러온 값은 "-"로 둔다. */
export function NumberCards({ gateway, gatewayError, budget, budgetError, taskNote, taskCount }: NumberCardsProps) {
  const total = budget?.total
  const limit = total?.monthly_limit_krw ?? null
  const left = total && limit !== null ? limit - total.used_krw : null
  const { current, previous, days } = gateway ?? {}
  const canCompare = previous !== undefined && previous.requests >= ENOUGH
  return (
    <dl className="number-cards">
      <NumberCard label={left !== null && left < 0 ? '한도를 넘은 금액' : '이번 달 남은 한도'} icon={Wallet} value={!total ? '-' : left === null ? '한도 없음' : won(Math.abs(left))} isOver={left !== null && left < 0}>
        {!total && budgetError && FAILED}
        {total && (limit === null ? `${won(total.used_krw)} 사용` : `${won(limit)} 가운데 ${total.usage_percent}% 사용`)}
        {total && limit !== null && <Meter percent={total.usage_percent} step={total.limit_step} label="이번 달 한도 사용률" />}
      </NumberCard>
      <NumberCard
        label="최근 7일 질문"
        icon={MessagesSquare}
        color="gray"
        value={current ? questions(current.requests) : '-'}
        trend={canCompare && <Trend now={current!.requests} before={previous.requests} />}
        line={days?.map((day) => day.requests)}
      >
        {previous ? `그 전 7일 ${questions(previous.requests)}` : gatewayError && FAILED}
      </NumberCard>
      <NumberCard
        label="최근 7일 쓴 금액"
        icon={Coins}
        color="blue"
        value={current ? won(current.used_krw) : '-'}
        trend={canCompare && <Trend now={current!.used_krw} before={previous.used_krw} />}
        line={days?.map((day) => day.used_krw)}
      >
        {previous ? `그 전 7일 ${won(previous.used_krw)}` : gatewayError && FAILED}
      </NumberCard>
      <NumberCard label="내가 처리할 신청" icon={ClipboardCheck} value={taskCount === null ? '-' : `${taskCount}건`}>
        {taskNote}
      </NumberCard>
    </dl>
  )
}

function NumberCard(props: { label: string; icon: LucideIcon; color?: 'gray' | 'blue'; value: string; isOver?: boolean; trend?: ReactNode; line?: number[]; children: ReactNode }) {
  const { label, icon: Icon, color = '', value, isOver, trend, line, children } = props
  return (
    <div className={`card number-card ${color}`}>
      <dt>{label}</dt>
      <dd className={isOver ? 'value over' : 'value'}>
        {value}
      </dd>
      <dd className="note">
        {trend} {children}
      </dd>
      <dd className="card-icon" aria-hidden>
        <Icon size={18} />
      </dd>
      {line && Math.max(...line) > 0 && (
        <dd className="line" aria-hidden>
          <Line values={line} />
        </dd>
      )}
    </div>
  )
}

/** 늘고 준 것이 좋은지 나쁜지는 회사마다 달라서 색을 넣지 않는다. */
function Trend({ now, before }: { now: number; before: number }) {
  if (before === 0) return null
  const change = Math.round(((now - before) / before) * 100)
  const Icon = change < 0 ? ArrowDownRight : ArrowUpRight
  const size = change >= 100 ? `${(now / before).toLocaleString('ko-KR', { maximumFractionDigits: 1 })}배` : `${Math.abs(change)}%`
  return (
    <span className="trend">
      {change !== 0 && <Icon size={12} aria-hidden />}
      <span className="hidden-text">그 전 7일{change >= 100 ? '의' : '보다'}</span> {change === 0 ? '그대로' : size}
      {change !== 0 && change < 100 && <span className="hidden-text">{change > 0 ? ' 늘었어요' : ' 줄었어요'}</span>}
    </span>
  )
}

/** 카드 바닥에 까는 7일의 흐름. 정확한 값은 아래 하루별 그래프에서 본다. */
function Line({ values }: { values: number[] }) {
  const most = Math.max(...values)
  const points = values.map((value, i) => `${(i / (values.length - 1)) * 100},${38 - (value / most) * 34}`).join(' ')
  return (
    <svg viewBox="0 0 100 40" preserveAspectRatio="none">
      <polyline points={points} />
    </svg>
  )
}

/** 핵심 숫자 아래의 작은 숫자. 토큰이 무엇인지 모르는 사람도 있어서 뜻을 함께 적는다. */
export function SmallNumbers({ gateway: { current, previous, models } }: { gateway: Gateway }) {
  const seconds = (ms: number | null) => (ms === null ? '-' : `${(ms / 1000).toFixed(1)}초`)
  const top = models && [...models].sort((a, b) => b.requests - a.requests)[0]
  const numbers = [
    ['입력 토큰', shortNumber(current.input_tokens), '직원이 AI에 보낸 글의 양'],
    ['출력 토큰', shortNumber(current.output_tokens), 'AI가 답한 글의 양'],
    ['평균 응답 시간', seconds(current.average_latency_ms), previous.requests >= ENOUGH ? `그 전 7일 ${seconds(previous.average_latency_ms)}` : '질문을 보내고 답을 받기까지'],
    ...(models ? [['가장 많이 답한 모델', top?.requests ? top.name : '-', top?.requests ? `${questions(top.requests)} 답함` : '']] : []),
  ]
  return (
    <dl className="card small-numbers">
      {numbers.map(([label, value, note]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className="one-line" title={value}>
            {value}
          </dd>
          <dd className="note">{note}</dd>
        </div>
      ))}
    </dl>
  )
}

const METRICS = {
  used_krw: { label: '쓴 금액', color: 'blue', show: won, unit: '원' },
  requests: { label: '질문 수', color: 'gray', show: questions, unit: '건' },
}

/** 눈금 사이. 1, 2, 5에 0을 붙인 값 가운데 눈금이 5개를 넘지 않는 가장 작은 것 */
export function tickStep(most: number, least = 1): number {
  const rough = Math.max(most, least) / 4
  const base = 10 ** Math.floor(Math.log10(rough))
  return Math.max([1, 2, 5, 10].map((n) => n * base).find((step) => step >= rough)!, least)
}

/** 하루별 막대. 막대에 올리거나 초점을 두면 정확한 값이 나온다. */
export function DailyChart({ gateway: { days, previous_days: before } }: { gateway: Gateway }) {
  const [metric, setMetric] = useState<keyof typeof METRICS>('used_krw')
  const [isComparing, setIsComparing] = useState(false)
  const { color, show, unit } = METRICS[metric]
  const shown = isComparing ? [...days, ...before] : days
  const step = tickStep(Math.max(...shown.map((day) => day[metric])))
  const tickCount = Math.max(Math.ceil(Math.max(...shown.map((day) => day[metric])) / step), 1)
  const height = (day: GatewayDay) => `${(day[metric] / (step * tickCount)) * 100}%`
  return (
    <>
      <div className="card-head chart-head">
        <div>
          <h2>하루별 사용량</h2>
          <p className="muted">{`${dayLabel(days[0].day)}부터 ${dayLabel(days[6].day)}까지`}</p>
        </div>
        <div className="chart-tools">
          <div className="switch" role="group" aria-label="보여줄 숫자">
            {Object.entries(METRICS).map(([key, { label }]) => (
              <button key={key} aria-pressed={metric === key} onClick={() => setMetric(key as keyof typeof METRICS)}>
                {label}
              </button>
            ))}
          </div>
          <button className="toggle" aria-pressed={isComparing} onClick={() => setIsComparing(!isComparing)}>
            그 전 7일과 비교
          </button>
        </div>
      </div>
      {isComparing && (
        <p className="legend small muted">
          <i className={color} /> 최근 7일 <i /> 그 전 7일
        </p>
      )}
      {shown.every((day) => day.requests === 0) ? (
        <p className="muted home-empty">아직 질문이 없어요. 직원이 AI를 쓰면 하루마다 여기에 보여요.</p>
      ) : (
        <div className={`chart ${color}`}>
          <div className="ticks small muted" aria-hidden>
            {Array.from({ length: tickCount + 1 }, (_, i) => (
              <span key={i} style={{ bottom: `${(i / tickCount) * 100}%` }}>
                {shortNumber(i * step)}
                {unit}
              </span>
            ))}
          </div>
          <ol>
            {days.map((day, i) => (
              <li key={day.day}>
                <button
                  aria-label={`${dayLabel(day.day)} ${show(day[metric])}${isComparing ? `, 그 전 7일의 같은 요일 ${show(before[i][metric])}` : ''}`}
                >
                  {isComparing && <i className="before" style={{ height: height(before[i]) }} />}
                  <i style={{ height: height(day) }} />
                  <span className="tip small">
                    <span>{dayLabel(day.day)}</span>
                    <b>{show(day[metric])}</b>
                    {isComparing && <span>{`${dayLabel(before[i].day)} ${show(before[i][metric])}`}</span>}
                  </span>
                </button>
                <span className="small muted" aria-hidden>
                  {Number(day.day.slice(8))}일 <span className="weekday">({new Date(day.day).toLocaleDateString('ko-KR', { weekday: 'short', timeZone: 'UTC' })})</span>
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </>
  )
}

const MODEL_COLORS = 3

/** 모델마다 쓴 금액. 색각 이상이 있어도 구분되게 세 개까지만 나누고 나머지는 하나로 묶는다. */
export function ModelCosts({ gateway: { models, current } }: { gateway: Gateway }) {
  const spent = models!.filter((model) => model.used_krw > 0)
  if (spent.length === 0) return <p className="muted">쓴 금액이 없어요.</p>
  const top = spent.slice(0, MODEL_COLORS)
  const rest = spent.slice(MODEL_COLORS)
  const names = top.map((model) => model.name).sort() // 순위가 바뀌어도 모델의 색은 그대로 둔다
  const parts = top.map((model) => ({ ...model, color: `var(--part-${names.indexOf(model.name) + 1})` }))
  if (rest.length > 0) {
    const sum = (key: 'requests' | 'used_krw' | 'percent') => rest.reduce((total, model) => total + model[key], 0)
    parts.push({ name: `나머지 ${rest.length}개`, requests: sum('requests'), used_krw: sum('used_krw'), percent: Math.round(sum('percent') * 10) / 10, color: 'var(--gray-fill)' })
  }
  const gap = parts.length > 1 ? 0.8 : 0
  let start = 0
  return (
    <>
      <p className="muted">색이 넓을수록 돈을 많이 쓴 모델이에요.</p>
      <div className="model-costs">
        <div className="donut">
          <svg viewBox="0 0 100 100" aria-hidden>
            {parts.map(({ name, percent, color }) => {
              const offset = -start
              start += percent
              return <circle key={name} cx="50" cy="50" r="41" pathLength="100" stroke={color} strokeDasharray={`${Math.max(percent - gap, 0.4)} 100`} strokeDashoffset={offset} />
            })}
          </svg>
          <p>
            <span className="small muted">최근 7일</span>
            <b>{won(current.used_krw)}</b>
          </p>
        </div>
        <ul>
          {parts.map(({ name, requests, used_krw, percent, color }) => (
            <li key={name}>
              <i style={{ background: color }} />
              <span>
                {name} <span className="small muted">{questions(requests)}</span>
              </span>
              <span>{won(used_krw)}</span>
              <span className="muted">{percent}%</span>
            </li>
          ))}
        </ul>
      </div>
    </>
  )
}

/** 직원이 답을 잘 받고 있는지. 예비 모델이 대신 답한 것은 직원에게는 답을 받은 것이다. */
export function Reliability({ gateway: { current, days } }: { gateway: Gateway }) {
  const { requests, failed, failed_percent, fallback_percent } = current
  if (failed_percent === null || fallback_percent === null) return <p className="muted">질문이 없어서 보여줄 숫자가 없어요.</p>
  const answered = Math.round((100 - failed_percent) * 10) / 10
  const small = failed > 0 && failed_percent === 0 // 반올림하면 0%지만 답을 못 받은 질문이 있다
  const worst = days.filter((day) => day.failed > 0).sort((a, b) => b.failed_percent! - a.failed_percent!).slice(0, 3)
  return (
    <>
      <div className="answered">
        <p className="row">
          답을 받은 질문 <b>{small ? '99.9% 이상' : `${answered}%`}</b>
        </p>
        <div className="answered-bar" aria-hidden>
          <i style={{ width: `${answered}%` }} />
        </div>
      </div>
      <dl className="reliability">
        <div>
          <dt>답을 받지 못함</dt>
          <dd>{small ? '0.1% 미만' : `${failed_percent}%`}</dd>
          <dd className="note">{`${questions(requests)} 가운데 ${questions(failed)}`}</dd>
        </div>
        <div>
          <dt>예비 모델이 대신 답함</dt>
          <dd>{fallback_percent}%</dd>
          <dd className="note">처음 모델이 실패했어요</dd>
        </div>
      </dl>
      <h3>답을 받지 못한 날</h3>
      {worst.length === 0 ? (
        <p className="muted">모든 질문이 답을 받았어요.</p>
      ) : (
        <ul className="worst">
          {worst.map((day) => (
            <li key={day.day} className="row">
              {dayLabel(day.day)}
              <span>
                <span className="small muted">{`${questions(day.requests)} 가운데 ${questions(day.failed)}`}</span> {day.failed_percent ? `${day.failed_percent}%` : '0.1% 미만'}
              </span>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}
