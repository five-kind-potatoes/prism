import { useState } from 'react'
import { consoleApi, type SecurityTraining } from './consoleApi'
import { today } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'

/** 학습용 보안 로그를 켜고 끄고 내려받는다. 질문 원문은 화면에 보여주지 않는다 */
export function SecurityTrainingCard({ onDone }: { onDone: (message: string) => void }) {
  const loaded = useLoad(consoleApi.securityTraining)
  const { isSending, error, send } = useSend()
  const [isDeleting, setIsDeleting] = useState(false)
  const { data } = loaded
  const run = (work: () => Promise<unknown>, message: string) =>
    void send(async () => {
      await work()
      setIsDeleting(false)
      loaded.retry()
      onDone(message)
    })
  const save = (change: Partial<SecurityTraining>) => data && run(() => consoleApi.setSecurityTraining({ is_on: data.is_on, keep_days: data.keep_days, ...change }), '설정 저장')
  const isEmpty = !data || data.waiting + data.ready === 0
  return (
    <section className="card security-training">
      <div className="card-head">
        <h2>학습용 보안 로그</h2>
        {data && (
          <label className="router-switch">
            <input type="checkbox" checked={data.is_on} disabled={isSending} onChange={(event) => save({ is_on: event.target.checked })} />
            <span className={`state ${data.is_on ? 'on' : 'off'}`}>{data.is_on ? '켜짐' : '꺼짐'}</span>
          </label>
        )}
      </div>
      {(!data || loaded.error) && <Waiting {...loaded} />}
      {data?.is_on && !data.has_internal && <p className="notice">사내 AI 미등록. 등록 전까지 수집 안 함</p>}
      {data && (
        <div className="security-training-row">
          <label>
            원문 최대 보관
            <select value={data.keep_days} disabled={isSending} onChange={(event) => save({ keep_days: Number(event.target.value) })}>
              {[1, 2, 3, 4, 5, 6, 7].map((days) => (
                <option key={days} value={days}>
                  {days}일
                </option>
              ))}
            </select>
          </label>
          <span className="muted">
            사내 AI 확인 대기 <b>{data.waiting.toLocaleString()}건</b>
          </span>
          <span className="muted">
            학습용 문장 <b>{data.ready.toLocaleString()}건</b>
          </span>
          <span className="security-actions">
            {isDeleting ? (
              <>
                <button disabled={isSending} onClick={() => setIsDeleting(false)}>
                  취소
                </button>
                <button className="security-block" disabled={isSending} onClick={() => run(consoleApi.deleteSecurityTraining, '학습용 보안 로그 삭제')}>
                  원문과 문장 모두 삭제
                </button>
              </>
            ) : (
              <>
                <button disabled={isSending || isEmpty} onClick={() => setIsDeleting(true)}>
                  삭제
                </button>
                <button disabled={isSending || !data.ready} onClick={() => run(download, '내려받기 완료 · 작업 기록에 저장')}>
                  내려받기
                </button>
              </>
            )}
          </span>
        </div>
      )}
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
    </section>
  )
}

async function download() {
  const url = URL.createObjectURL(await consoleApi.downloadSecurityTraining())
  Object.assign(document.createElement('a'), { href: url, download: `학습용_보안로그_${today()}.jsonl` }).click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
