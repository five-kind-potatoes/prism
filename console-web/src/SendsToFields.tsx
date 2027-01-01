import type { SendsTo } from './consoleApi'

export const SENDS_TO: Record<SendsTo, string> = { internal: '사내 AI', external: '외부 AI' }
/** 처음에 골라져 있는 곳. 사내 AI가 없으면 외부 AI만 고를 수 있다 */
export const firstSendsTo = (hasInternalAI: boolean): SendsTo => (hasInternalAI ? 'internal' : 'external')

/** 보안 예외를 승인할 때, 승인한 정보가 든 질문을 어느 AI로 보낼지 고른다 */
export function SendsToFields({ value, hasInternalAI, onChange }: { value: SendsTo; hasInternalAI: boolean; onChange: (value: SendsTo) => void }) {
  return (
    <>
      <fieldset className="sends-to">
        <legend>보낼 곳</legend>
        {(Object.keys(SENDS_TO) as SendsTo[]).map((name) => {
          const isOff = name === 'internal' && !hasInternalAI
          return (
            <label key={name}>
              <input type="radio" name="sends-to" checked={value === name} disabled={isOff} onChange={() => onChange(name)} />
              <span>
                {SENDS_TO[name]}
                {isOff && <span className="small muted"> 미등록</span>}
              </span>
            </label>
          )
        })}
      </fieldset>
      {value === 'external' && (
        <p role="status" className="notice danger">
          승인한 정보가 가림 없이 외부 AI로 전송됨
        </p>
      )}
    </>
  )
}
