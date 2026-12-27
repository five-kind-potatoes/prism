import { AlertTriangle, CircleAlert } from 'lucide-react'
import type { LimitStep } from './api'

export const stepOf = (percent: number): LimitStep => (percent >= 100 ? 100 : percent >= 90 ? 90 : percent >= 80 ? 80 : 0)

/** 한도를 얼마나 썼는지 보여주는 막대. 눈금은 알림이 가는 80%와 90%다. */
export function Meter({ percent, step, label, hasTicks }: { percent: number | null; step: LimitStep; label: string; hasTicks?: boolean }) {
  if (percent === null) return <div className="meter none" />
  return (
    <div
      className={`meter step-${step} ${hasTicks ? 'large' : ''}`}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.min(percent, 100)}
      aria-valuetext={`${percent}%`}
    >
      <div className="fill" style={{ width: `${Math.min(percent, 100)}%` }} />
      {hasTicks && [80, 90].map((tick) => <i key={tick} style={{ left: `${tick}%` }} />)}
    </div>
  )
}

export function Status({ step }: { step: LimitStep }) {
  if (step === 0) return null
  const Icon = step === 100 ? CircleAlert : AlertTriangle
  return (
    <span className={`status step-${step}`}>
      <Icon size={13} aria-hidden />
      {step === 100 ? '한도 도달' : `${step}% 이상`}
    </span>
  )
}
