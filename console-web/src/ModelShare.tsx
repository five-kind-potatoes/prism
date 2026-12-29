import { type PointerEvent, useMemo, useState } from 'react'
import type { HomeBudget } from './api'
import { colorOf, count, MONTH, modelsOf, percent, usageOf } from './UsagePage'

/** 홈의 모델별 비중. 통계총괄의 "가장 많이 쓴 모델"과 같은 값(이번 달 요청 수)을 도넛으로 보여준다. 조각이나 이름에 마우스를 올리면 그 모델만 강조한다 */
export function ModelShare({ budget, team }: { budget: HomeBudget; team?: string }) {
  const models = useMemo(() => modelsOf(usageOf(budget).filter((r) => r.day >= MONTH() && (!team || r.team === team))), [budget, team])
  const [picked, setPicked] = useState<{ name: string; x?: number; y?: number }>() // 자리(x, y)는 조각에 올렸을 때만 있다
  const all = models.reduce((sum, m) => sum + m.requests, 0)
  if (all === 0) return <p className="muted home-empty">이번 달 요청이 없어요.</p>
  const gap = models.length > 1 ? 0.8 : 0
  let start = 0
  const shown = models.find(({ name }) => name === picked?.name) ?? models[0]
  const stateOf = (name: string) => (picked ? (name === shown.name ? 'picked' : 'faded') : undefined)
  function follow(name: string, event: PointerEvent<SVGCircleElement>) {
    const box = event.currentTarget.ownerSVGElement!.getBoundingClientRect()
    setPicked({ name, x: event.clientX - box.left, y: event.clientY - box.top })
  }
  return (
    <div className="model-share">
      <div className="donut" onPointerLeave={() => setPicked(undefined)}>
        <svg viewBox="0 0 100 100" role="img" aria-label={`가장 많이 쓴 모델은 ${models[0].name}, 요청의 ${percent(models[0].requests, all)}`}>
          {models.map(({ name, requests }) => {
            const part = (requests / all) * 100
            const offset = -start
            start += part
            return (
              <circle
                key={name}
                className={stateOf(name)}
                onPointerMove={(event) => follow(name, event)}
                onPointerDown={(event) => follow(name, event)}
                onPointerLeave={() => setPicked(undefined)}
                cx="50"
                cy="50"
                r="41"
                pathLength="100"
                stroke={colorOf(name)}
                strokeDasharray={`${Math.max(part - gap, 0.4)} 100`}
                strokeDashoffset={offset}
              />
            )
          })}
        </svg>
        <p aria-hidden>
          <b>{percent(shown.requests, all)}</b>
          <span className="small muted">요청 비중</span>
        </p>
        {picked?.x !== undefined && (
          <div className="tip small" style={{ left: Math.max(picked.x, 64), top: picked.y }}>
            <b>
              <i style={{ background: colorOf(shown.name) }} />
              {shown.name}
            </b>
            <span>
              요청 {count(shown.requests)}, {percent(shown.requests, all)}
            </span>
          </div>
        )}
      </div>
      <ol>
        {models.map(({ name, requests }) => (
          <li key={name} className={stateOf(name)} onPointerEnter={() => setPicked({ name })} onPointerLeave={() => setPicked(undefined)}>
            <i style={{ background: colorOf(name) }} />
            <span>{name}</span>
            <span>{percent(requests, all)}</span>
          </li>
        ))}
      </ol>
    </div>
  )
}
