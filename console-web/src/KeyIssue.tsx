import { ChevronLeft } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { addDays, shortNumber, today } from './format'
import { Secret } from './KeyPage'
import { ON_LIMIT, providerOf, TEAMS } from './policyExample'
import { hasKey, issueKey, keyLimits, policyOf, store } from './policyStore'

const DAYS = [30, 90, 180, 365]
const MOST_DAYS = 3650 // MVP에서 정할 수 있는 가장 긴 기간
const toNumber = (text: string) => Number(text.replace(/\D/g, '').slice(0, 9))

/** 키 발급 화면. MVP의 POST /teams/{id}/keys(서비스 이름, 만료, 별칭)와 PATCH /teams/{id}/keys/{id}/limits(분당 한도)로 저장할 수 있는 것만 받는다 */
export function IssueForm({ team: firstTeam, onBack }: { team: string; onBack: () => void }) {
  const [team, setTeam] = useState(firstTeam)
  const [service, setService] = useState('')
  const [days, setDays] = useState(90)
  const [isOwnDays, setIsOwnDays] = useState(false)
  const [isAll, setIsAll] = useState(true)
  const [picked, setPicked] = useState<string[]>([])
  const [own, setOwn] = useState<{ requests: number; tokens: number }>() // 비어 있으면 팀 정책의 값
  const [error, setError] = useState('')
  const [secret, setSecret] = useState('')

  const policy = policyOf(team)
  const limits = keyLimits({ team, limits: own })
  const aliases = isAll ? store.aliases.map(({ name }) => name) : store.aliases.map(({ name }) => name).filter((name) => picked.includes(name))
  const name = service.trim()
  const isDaysOk = days >= 1 && days <= MOST_DAYS

  function issue(event: FormEvent) {
    event.preventDefault()
    if (!name) return setError('서비스 이름을 입력해 주세요')
    if (hasKey(team, name)) return setError('이 팀에 같은 이름의 키가 있어요. 목록에서 그 키를 교체해 주세요')
    if (!isDaysOk) return setError(`사용 기간은 1일부터 ${MOST_DAYS.toLocaleString('ko-KR')}일까지 정할 수 있어요`)
    if (!isAll && aliases.length === 0) return setError('사용할 모델 별칭을 하나 이상 골라 주세요')
    if (limits.requests < 1 || limits.tokens < 1) return setError('분당 한도는 1 이상이어야 해요')
    setSecret(issueKey({ team, service: name, aliases: isAll ? null : [...aliases].sort(), limits: own, days }))
  }
  return (
    <>
      <button type="button" className="link back-link" onClick={onBack}>
        <ChevronLeft size={16} aria-hidden /> Prism 키 목록
      </button>
      <form className="issue" onSubmit={issue} onChange={() => setError('')}>
        <div className="issue-main">
          <Part title="사용처" note="키를 쓸 서비스예요. 요청 기록과 비용이 이 팀과 서비스로 쌓여요.">
            <div className="policy-pair">
              <label>
                팀
                <select value={team} onChange={(event) => setTeam(event.target.value)}>
                  {TEAMS.map((name) => (
                    <option key={name}>{name}</option>
                  ))}
                </select>
              </label>
              <label>
                서비스 이름
                <input autoFocus value={service} maxLength={100} placeholder="예: 사내 규정 챗봇" onChange={(event) => setService(event.target.value)} />
              </label>
            </div>
          </Part>
          <Part title="사용 기간" note="기간이 끝나면 이 키로 온 요청을 거절해요. 끝나기 전에 새 키로 교체할 수 있어요.">
            <div className="issue-days" role="group" aria-label="사용 기간">
              {DAYS.map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={!isOwnDays && days === value}
                  onClick={() => {
                    setIsOwnDays(false)
                    setDays(value)
                    setError('')
                  }}
                >
                  {value}일
                </button>
              ))}
              <button type="button" aria-pressed={isOwnDays} onClick={() => setIsOwnDays(true)}>
                직접 입력
              </button>
              {isOwnDays && (
                <label className="issue-own">
                  <input autoFocus inputMode="numeric" aria-label="사용 기간(일)" aria-invalid={!isDaysOk} value={days || ''} onChange={(event) => setDays(toNumber(event.target.value))} />일
                </label>
              )}
            </div>
          </Part>
          <Part title="모델 권한" note="이 키로 부를 수 있는 모델 별칭이에요. 발급한 뒤에는 바꿀 수 없어요.">
            <Choice name="models" isFirst={isAll} onPick={setIsAll} labels={['모든 별칭', '별칭 선택']} notes={['나중에 추가한 별칭도 쓸 수 있어요', '고른 별칭으로 온 요청만 받아요']} />
            {!isAll && (
              <ul className="issue-aliases">
                {store.aliases.map(({ name, model }) => (
                  <li key={name}>
                    <label>
                      <input type="checkbox" checked={picked.includes(name)} onChange={(event) => setPicked(event.target.checked ? [...picked, name] : picked.filter((other) => other !== name))} />
                      <span>{name}</span>
                      <span className="small muted">
                        {model} · {providerOf(model)}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </Part>
          <Part title="호출 한도" note="프로그램 오류로 호출이 몰리는 것을 막아요. 한도를 넘으면 다음 1분까지 요청을 거절해요.">
            <Choice
              name="limits"
              isFirst={!own}
              onPick={(isFirst) => setOwn(isFirst ? undefined : limits)}
              labels={['팀 정책의 값', '직접 설정']}
              notes={[`분당 ${policy.keyRequestsPerMinute.toLocaleString('ko-KR')}회, ${shortNumber(policy.keyTokensPerMinute)} 토큰`, '이 키에만 다른 한도를 적용해요']}
            />
            {own && (
              <div className="policy-pair">
                <label>
                  분당 요청 수
                  <input inputMode="numeric" value={own.requests ? own.requests.toLocaleString('ko-KR') : ''} onChange={(event) => setOwn({ ...own, requests: toNumber(event.target.value) })} />
                </label>
                <label>
                  분당 토큰 수
                  <input inputMode="numeric" value={own.tokens ? own.tokens.toLocaleString('ko-KR') : ''} onChange={(event) => setOwn({ ...own, tokens: toNumber(event.target.value) })} />
                </label>
              </div>
            )}
          </Part>
        </div>
        <section className="card issue-summary" aria-label="발급 내용">
          <h2>발급 내용</h2>
          <dl>
            <Fact label="서비스">{name || '-'}</Fact>
            <Fact label="팀">{team}</Fact>
            <Fact label="만료일">{isDaysOk ? addDays(today(), days) : '-'}</Fact>
            <Fact label="모델 별칭">{isAll ? '모든 별칭' : aliases.join(', ') || '-'}</Fact>
            <Fact label="키 분당 한도">
              {limits.requests.toLocaleString('ko-KR')}회 · {shortNumber(limits.tokens)} 토큰
            </Fact>
          </dl>
          <h3>함께 적용되는 팀 설정</h3>
          <dl>
            <Fact label="팀 분당 한도">
              {policy.requestsPerMinute.toLocaleString('ko-KR')}회 · {shortNumber(policy.tokensPerMinute)} 토큰
            </Fact>
            <Fact label="예산 초과 시">{ON_LIMIT[policy.onLimit][0]}</Fact>
          </dl>
          {error && (
            <p role="alert" className="notice danger">
              {error}
            </p>
          )}
          <button className="primary">키 발급</button>
        </section>
      </form>
      {secret && <Issued secret={secret} alias={aliases[0] ?? 'prism-fast'} onClose={onBack} />}
    </>
  )
}

function Part({ title, note, children }: { title: string; note: string; children: ReactNode }) {
  return (
    <section className="card">
      <h2>{title}</h2>
      <p className="muted">{note}</p>
      {children}
    </section>
  )
}

function Choice({ name, isFirst, onPick, labels, notes }: { name: string; isFirst: boolean; onPick: (isFirst: boolean) => void; labels: [string, string]; notes: [string, string] }) {
  return (
    <div className="issue-choice" role="radiogroup">
      {[true, false].map((value, i) => (
        <label key={labels[i]}>
          <input type="radio" name={name} checked={isFirst === value} onChange={() => onPick(value)} />
          <span>
            {labels[i]}
            <span className="small muted policy-note">{notes[i]}</span>
          </span>
        </label>
      ))}
    </div>
  )
}

const Fact = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="row">
    <dt className="muted">{label}</dt>
    <dd>{children}</dd>
  </div>
)

/** 발급한 키와 바로 써 볼 수 있는 호출 예시. 실수로 닫지 않게 Esc로는 닫히지 않는다 */
function Issued({ secret, alias, onClose }: { secret: string; alias: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  const example = `curl http://localhost:8002/v1/chat/completions \\
  -H "Authorization: Bearer 발급한_키" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${alias}",
    "messages": [{"role": "user", "content": "안녕하세요"}]
  }'`
  return (
    <dialog ref={dialog} className="issued" onClose={onClose} onKeyDown={(event) => event.key === 'Escape' && event.preventDefault()} aria-labelledby="key-title">
      <Secret secret={secret} onClose={() => dialog.current?.close()}>
        <h3>호출 예시</h3>
        <pre className="small">{example}</pre>
      </Secret>
    </dialog>
  )
}
