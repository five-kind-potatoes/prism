import { type CachedService, consoleApi } from './consoleApi'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'

const usd = (value: number) => `$${value.toLocaleString('en-US', { maximumFractionDigits: 4 })}`

/** 뜻이 같은 질문에 저장한 답변을 다시 보내는 캐시. 질문과 답변을 저장하므로 전체 관리자만 본다 */
export function AnswerCache() {
  const loaded = useLoad(consoleApi.cachedServices)
  const { isSending, error, send } = useSend()
  const services = loaded.data ?? []
  const change = (work: () => Promise<CachedService>) =>
    void send(async () => {
      await work()
      loaded.retry()
    })
  const saved = services.reduce((sum, s) => sum + Number(s.saved_usd), 0)
  const hits = services.reduce((sum, s) => sum + s.hits, 0)
  return (
    <section className="card">
      <div className="card-head">
        <h2>답변 캐시</h2>
        {hits > 0 && (
          <span className="small muted">
            최근 30일 {hits.toLocaleString()}건 재사용 · {usd(saved)} 절감
          </span>
        )}
      </div>
      <p className="muted">뜻이 같은 질문에는 모델을 부르지 않고 저장한 답변을 보내요. 규정 안내처럼 누가 물어도 답이 같은 서비스에만 켜 주세요.</p>
      <p className="small muted">켜면 질문과 답변을 30일 동안 저장해요. 전화번호 같은 개인정보가 발견된 질문은 저장하지 않지만, 이름과 주소는 찾지 못해요. 끄면 저장한 답변도 지워요.</p>
      {(!loaded.data || loaded.error) && <Waiting {...loaded} />}
      {loaded.data && services.length === 0 && <p className="muted home-empty">등록된 서비스가 없어요. 서비스 키를 발급하면 여기에 보여요.</p>}
      <ul className="router-list">
        {services.map((service) => (
          <li key={service.id}>
            <div>
              <b>{service.name}</b> <span className="small muted">{service.team}</span>
              {(service.is_on || service.hits > 0) && (
                <p className="small muted">
                  저장한 답변 {service.answers.toLocaleString()}개 · 최근 30일 요청 {service.requests.toLocaleString()}건 중 {service.hits.toLocaleString()}건 재사용 · {usd(Number(service.saved_usd))} 절감
                </p>
              )}
            </div>
            <div className="row">
              {service.answers > 0 && (
                <button type="button" className="rail-link" disabled={isSending} onClick={() => change(() => consoleApi.clearCache(service))}>
                  비우기
                </button>
              )}
              <label className="router-switch">
                <input type="checkbox" aria-label={`${service.name} 답변 캐시`} checked={service.is_on} disabled={isSending} onChange={(event) => change(() => consoleApi.switchCache(service, event.target.checked))} />
                {service.is_on ? '켜짐' : '꺼짐'}
              </label>
            </div>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
    </section>
  )
}
