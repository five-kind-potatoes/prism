import { type FormEvent, useEffect, useRef, useState } from 'react'
import { EMPLOYEE_SERVICE } from './budgetMath'
import { consoleApi, type Service } from './consoleApi'
import { dollars } from './format'
import { useSend } from './KeyPage'

const REUSE: Record<Service['answer_reuse'], [label: string, note: string]> = {
  off: ['쓰지 않음', '질문마다 AI가 새로 답해요.'],
  same: ['같은 질문', '글자까지 똑같은 질문이면 저장해 둔 답변을 보내요.'],
  similar: ['같은 질문과 말투만 다른 질문', '"연차 신청 방법 알려줘"와 "연차는 어떻게 신청해?"를 같은 질문으로 봐요. 자주 묻는 질문에 답하는 챗봇에만 켜세요.'],
}
const MINUTES: [minutes: number, label: string][] = [
  [10, '10분'],
  [60, '1시간'],
  [360, '6시간'],
  [1440, '하루'],
]
const TURNS = [10, 20, 30, 50]

/** 목록에서 켜 둔 것과 이번 달에 아낀 금액을 한 줄로 보여준다 */
export const savingNote = (s: Service) =>
  [s.answer_reuse !== 'off' && '답변 재사용 켜짐', s.reused > 0 && `이번 달 ${s.reused}건 재사용, ${dollars(s.saved_usd)} 아낌`, s.keep_turns !== null && '긴 대화 줄이기 켜짐'].filter(Boolean).join(' · ')

/** 서비스마다 정하는 비용 줄이기. 답변을 저장하는 일이라 전체 관리자만 연다 */
export function SavingDialog({ service, onClose }: { service: Service; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [reuse, setReuse] = useState(service.answer_reuse)
  const [minutes, setMinutes] = useState(service.answer_reuse_minutes)
  const [turns, setTurns] = useState(service.keep_turns)
  const { isSending, error, setError, send } = useSend()
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const run = (work: () => Promise<unknown>) =>
    void send(async () => {
      await work()
      dialog.current?.close()
    })
  function save(event: FormEvent) {
    event.preventDefault()
    run(() => consoleApi.setSaving(service, { answer_reuse: reuse, answer_reuse_minutes: minutes, keep_turns: turns }))
  }
  const choices = MINUTES.some(([value]) => value === minutes) ? MINUTES : [...MINUTES, [minutes, `${minutes}분`] as [number, string]]
  const turnChoices = turns === null || TURNS.includes(turns) ? TURNS : [...TURNS, turns].sort((a, b) => a - b)
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="saving-title">
      <form onSubmit={save} onChange={() => setError('')}>
        <h2 id="saving-title">{service.name} 비용 줄이기</h2>
        {service.name === EMPLOYEE_SERVICE ? (
          <p className="small muted">직원 개인이 쓰는 키라 답변 재사용은 켤 수 없어요.</p>
        ) : (
          <label>
            답변 재사용
            <select value={reuse} onChange={(event) => setReuse(event.target.value as Service['answer_reuse'])}>
              {Object.entries(REUSE).map(([value, [label]]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <span className="small muted">{REUSE[reuse][1]}</span>
          </label>
        )}
        {reuse !== 'off' && (
          <>
            <label>
              답변을 저장해 두는 시간
              <select value={minutes} onChange={(event) => setMinutes(Number(event.target.value))}>
                {choices.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <span className="small muted">지나면 저절로 지워져요. 암호화해서 저장하고, 질문은 저장하지 않아요.</span>
            </label>
            <p className="notice warn small">
              "내 연차 며칠 남았어?"처럼 사람마다 답이 달라지는 서비스에는 켜지 마세요. 같은 팀 사람에게 같은 답이 나가요. 개인정보나 기밀이 탐지된 질문과 도구를 쓰는 질문은 저장하지 않아요.
            </p>
          </>
        )}
        {service.answer_reuse !== 'off' && (
          <p className="small">
            규정이나 안내가 바뀌었나요?{' '}
            <button type="button" className="link small saving-link" disabled={isSending} onClick={() => run(() => consoleApi.clearAnswers(service))}>
              저장한 답변 비우기
            </button>
          </p>
        )}
        <label>
          긴 대화 줄이기
          <select value={turns ?? ''} onChange={(event) => setTurns(event.target.value ? Number(event.target.value) : null)}>
            <option value="">줄이지 않음</option>
            {turnChoices.map((value) => (
              <option key={value} value={value}>
                최근 질문 {value}개는 꼭 남기기
              </option>
            ))}
          </select>
          <span className="small muted">{turns === null ? '대화 전체를 매번 AI에 보내요.' : `질문이 ${turns * 2}개가 되면 오래된 질문과 답변 ${turns}개를 빼고 보내요. AI는 뺀 내용을 기억하지 못해요.`}</span>
        </label>
        <p className="small muted">저장하면 다음 요청부터 바로 적용되고, 그동안 저장한 답변은 쓰지 않아요.</p>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            취소
          </button>
          <button type="submit" className="primary" disabled={isSending}>
            저장
          </button>
        </div>
      </form>
    </dialog>
  )
}
