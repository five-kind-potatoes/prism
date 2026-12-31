import { Lock } from 'lucide-react'
import { dayLabel } from './format'

/** 인사 시스템에서 받아 콘솔에서 바꿀 수 없다는 표시 */
export const HrLock = ({ at }: { at: string }) => (
  <span className="small muted hr-lock" title={`${dayLabel(at)}에 인사 시스템에서 받음. 바꾸려면 파일을 다시 올려 주세요`}>
    <Lock size={14} aria-hidden /> 인사 시스템
  </span>
)
