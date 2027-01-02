import { useState } from 'react'
import { consoleApi, type ModelAnswer } from './consoleApi'
import { TrialView } from './GuardDialogs'
import { itemBody, type Member } from './guardExample'
import { useSend } from './KeyPage'
import { Failure } from './PolicyDialogs'
import { FAST, SMART } from './policyText'

const AUTO = 'prism-auto'

/** 왼쪽에서 고른 모델에 질문을 보내 실제 답변을 보는 칸. 검사에서 막으면 모델을 부르지 않는다 */
export function ModelTrial({ alias, members, allows, wait }: { /** 고른 모델. 허용한 모델이 없으면 비어 있다 */ alias: string | undefined; /** 적용하지 않은 변경까지 넣은 검사 항목 */ members: Member[]; allows: (alias: string) => boolean; /** 아직 시험할 수 없는 까닭 */ wait?: string | false }) {
  const [text, setText] = useState('')
  const [done, setDone] = useState<{ key: string; items: Member[]; answer: ModelAnswer } | null>(null)
  const { isSending, error, setError, send } = useSend()
  // 게이트웨이처럼, 자동 선택은 둘 중 하나만 허용했으면 그것을 쓴다
  const model = alias === AUTO && allows(FAST) !== allows(SMART) ? (allows(FAST) ? FAST : SMART) : alias
  const body = members.map((m) => ({ ...itemBody(m), action: m.act }))
  // 질문이나 모델, 검사 항목을 바꾸면 앞의 답변은 맞지 않아 지운다
  const key = JSON.stringify([text, model, body])
  const now = done?.key === key ? done : null
  return (
    <section className="card pol-panel" aria-label="시험 질문">
      <h2>시험 질문</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (model) void send(async () => setDone({ key, items: members, answer: await consoleApi.askModel(model, text, body) }))
        }}
      >
        <div className="co-head co-model">
          <span>AI 모델</span>
          <b className={alias ? 'co-on' : 'muted'}>{alias ?? '허용한 모델 없음'}</b>
        </div>
        <label htmlFor="policy-ask">질문</label>
        <textarea
          id="policy-ask"
          rows={3}
          maxLength={2000}
          placeholder="질문 입력"
          value={text}
          onChange={(event) => {
            setError('')
            setText(event.target.value)
          }}
        />
        <button className="primary" disabled={isSending || !text.trim() || !model || !!wait}>
          {isSending ? '답변 대기 중' : '질문하기'}
        </button>
      </form>
      <div className="pol-scroll pol-trial" role="region" aria-label="답변" aria-live="polite" tabIndex={0}>
        {wait && <p className="muted">{wait}</p>}
        <Failure error={error} />
        {now?.answer.answer != null && (
          <section>
            <div className="co-found">
              <h3>답변</h3>
              <span className="pol-result">{now.answer.model}</span>
            </div>
            <blockquote>{now.answer.answer || '빈 답변'}</blockquote>
            {now.answer.is_cut && <p className="muted">시험 답변 길이 제한으로 여기까지</p>}
          </section>
        )}
        {now && now.answer.guard.result !== 'pass' && (
          <section className="rail-result">
            <TrialView items={now.items} result={now.answer.guard} />
          </section>
        )}
      </div>
    </section>
  )
}
