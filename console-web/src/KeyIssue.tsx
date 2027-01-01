import { Check, ChevronLeft, Copy, Download } from 'lucide-react'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { addDays, shortNumber, today } from './format'
import { type Alias, consoleApi, ConsoleError, type KeyLimits, type KeyOwner, type Team } from './consoleApi'
import { Secret, useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { buildResetCommand, buildSetupCommand, defaultGatewayUrl, defaultOs, type OsKind, SETUP_DOWNLOAD_URL, SETUP_FILENAME, type ToolKind } from './toolSetup'

const DAYS = [30, 90, 180, 365]
const MOST_DAYS = 3650 // 서버가 받는 가장 긴 기간
/** 따로 정하지 않은 키의 분당 한도. DB의 기본값(00009_add_limits.sql)과 같다 */
const BASE_LIMITS: KeyLimits = { requests_per_minute: 100, tokens_per_minute: 300_000 }
const ON_LIMIT: Record<Team['on_limit'], string> = { block: '차단', downgrade: '80%부터 저비용 모델, 100%에서 차단', notify: '알림만' }
const toNumber = (text: string) => Number(text.replace(/\D/g, '').slice(0, 9))

/** 키 발급 화면. teamName은 목록에서 고른 팀이고, 고르지 않았으면 비어 있다 */
export function IssueForm({ teamName, onBack }: { teamName: string; onBack: () => void }) {
  const loaded = useLoad(async () => {
    const [teams, aliases, employees] = await Promise.all([consoleApi.teams(), consoleApi.aliases(), consoleApi.keyOwners()])
    return { teams: teams.filter(({ id }) => can('key.edit', id)), aliases, employees }
  })
  const teams = loaded.data?.teams ?? []
  const sending = useSend() // 보내는 동안 나가면 키 원문을 볼 수 없어서 뒤로 가기도 잠근다
  return (
    <>
      <div className="issue-top">
        <button type="button" className="link back-link" disabled={sending.isSending} onClick={onBack}>
          <ChevronLeft size={16} aria-hidden /> Prism 키 목록
        </button>
        <a className="button" href={SETUP_DOWNLOAD_URL} download={SETUP_FILENAME}>
          <Download size={16} aria-hidden /> 연결 프로그램 (.exe)
        </a>
      </div>
      {!loaded.data ? (
        <Waiting {...loaded} />
      ) : teams.length === 0 ? (
        <p className="muted home-empty">등록된 팀이 없어요. 팀을 먼저 등록해 주세요.</p>
      ) : (
        <Form teams={teams} all={loaded.data.aliases} employees={loaded.data.employees} firstTeam={teams.find(({ name }) => name === teamName) ?? teams[0]} sending={sending} onBack={onBack} />
      )}
    </>
  )
}

function Form({ teams, all, employees, firstTeam, sending, onBack }: { teams: Team[]; all: Alias[]; employees: KeyOwner[]; firstTeam: Team; sending: ReturnType<typeof useSend>; onBack: () => void }) {
  const [team, setTeam] = useState(firstTeam)
  const [isService, setIsService] = useState(true)
  const [service, setService] = useState('')
  const [accountId, setAccountId] = useState(0)
  const [days, setDays] = useState(90)
  const [isOwnDays, setIsOwnDays] = useState(false)
  const [isAll, setIsAll] = useState(true)
  const [picked, setPicked] = useState<string[]>([])
  const [own, setOwn] = useState<KeyLimits>() // 비어 있으면 기본값
  const { isSending, error, setError, send } = sending
  const [issued, setIssued] = useState<{ secret: string; isLimited: boolean }>()

  const limits = own ?? BASE_LIMITS
  const aliases = all.map(({ alias }) => alias).filter((alias) => isAll || picked.includes(alias))
  const members = employees.filter((e) => e.team_id === team.id)
  const owner = members.find(({ id }) => id === accountId)
  // 직원용 키는 직원마다 하나씩 만들어, 사번으로 이름이 겹치지 않게 한다
  const name = isService ? service.trim() : owner ? `${owner.name} (${owner.employee_no})` : ''
  const isDaysOk = days >= 1 && days <= MOST_DAYS

  function issue(event: FormEvent) {
    event.preventDefault()
    if (!name) return setError(isService ? '서비스 이름을 입력해 주세요' : '키를 쓸 직원을 골라 주세요')
    if (!isDaysOk) return setError(`사용 기간은 1일부터 ${MOST_DAYS.toLocaleString('ko-KR')}일까지 정할 수 있어요`)
    if (!isAll && aliases.length === 0) return setError('사용할 모델 별칭을 하나 이상 골라 주세요')
    if (limits.requests_per_minute < 1 || limits.tokens_per_minute < 1) return setError('분당 한도는 1 이상이어야 해요')
    void send(async () => {
      const key = await consoleApi.issueKey(team.id, { name, ...(!isService && { account_id: accountId }), expires_in_days: days, allowed_aliases: isAll ? null : aliases }).catch((reason: unknown) => {
        if (reason instanceof ConsoleError && reason.status === 409) throw new Error(isService ? '이 팀에 같은 이름의 키가 있어요. 목록에서 그 키를 교체해 주세요' : '이 직원의 키가 이미 있어요. 목록에서 그 키를 교체해 주세요')
        throw reason
      })
      // 키는 이미 발급됐고 원문은 다시 볼 수 없으므로, 한도를 저장하지 못해도 원문은 꼭 보여준다
      const isLimited = !own || (await consoleApi.setKeyLimits(team.id, key.id, own).then(() => true, () => false))
      setIssued({ secret: key.key, isLimited })
    })
  }
  return (
    <>
      <form className="issue" onSubmit={issue} onChange={() => setError('')}>
        <div className="issue-main">
          <Part title="사용처" note={isService ? '키를 쓸 서비스예요. 요청 기록과 비용이 이 서비스로 쌓여요. 전에 쓰던 이름을 넣으면 그 서비스의 사용액과 한도가 이어져요.' : '키를 쓸 직원이에요. 이 키로 쓴 금액은 직원의 팀 예산에서 나가고, 직원 한도에도 들어가요.'}>
            <Choice name="target" isFirst={isService} onPick={setIsService} labels={['서비스', '직원']} notes={['챗봇처럼 여러 사람이 쓰는 프로그램', 'Claude Code처럼 한 사람이 쓰는 도구']} />
            <div className="policy-pair">
              <label>
                팀
                <select value={team.id} onChange={(event) => setTeam(teams.find(({ id }) => id === Number(event.target.value))!)}>
                  {teams.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              {isService ? (
                <label>
                  서비스 이름
                  <input autoFocus value={service} maxLength={100} placeholder="예: 사내 규정 챗봇" onChange={(event) => setService(event.target.value)} />
                </label>
              ) : (
                <label>
                  직원
                  <select value={owner?.id ?? 0} onChange={(event) => setAccountId(Number(event.target.value))}>
                    <option value={0}>{members.length === 0 ? '고를 수 있는 직원 없음' : '선택'}</option>
                    {members.map((e) => (
                      <option key={e.id} value={e.id}>
                        {e.name} ({e.employee_no})
                      </option>
                    ))}
                  </select>
                </label>
              )}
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
                {all.map(({ alias: name, provider, model }) => (
                  <li key={name}>
                    <label>
                      <input type="checkbox" checked={picked.includes(name)} onChange={(event) => setPicked(event.target.checked ? [...picked, name] : picked.filter((other) => other !== name))} />
                      <span>{name}</span>
                      <span className="small muted">
                        {model} · {provider}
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
              labels={['기본값', '직접 설정']}
              notes={[`분당 ${BASE_LIMITS.requests_per_minute.toLocaleString('ko-KR')}회, ${shortNumber(BASE_LIMITS.tokens_per_minute)} 토큰`, '이 키에만 다른 한도를 적용해요']}
            />
            {own && (
              <div className="policy-pair">
                <label>
                  분당 요청 수
                  <input inputMode="numeric" value={own.requests_per_minute ? own.requests_per_minute.toLocaleString('ko-KR') : ''} onChange={(event) => setOwn({ ...own, requests_per_minute: toNumber(event.target.value) })} />
                </label>
                <label>
                  분당 토큰 수
                  <input inputMode="numeric" value={own.tokens_per_minute ? own.tokens_per_minute.toLocaleString('ko-KR') : ''} onChange={(event) => setOwn({ ...own, tokens_per_minute: toNumber(event.target.value) })} />
                </label>
              </div>
            )}
          </Part>
        </div>
        <section className="card issue-summary" aria-label="발급 내용">
          <h2>발급 내용</h2>
          <dl>
            <Fact label={isService ? '서비스' : '직원'}>{name || '-'}</Fact>
            <Fact label="팀">{team.name}</Fact>
            <Fact label="만료일">{isDaysOk ? addDays(today(), days) : '-'}</Fact>
            <Fact label="모델 별칭">{isAll ? '모든 별칭' : aliases.join(', ') || '-'}</Fact>
            <Fact label="키 분당 한도">
              {limits.requests_per_minute.toLocaleString('ko-KR')}회 · {shortNumber(limits.tokens_per_minute)} 토큰
            </Fact>
          </dl>
          <h3>함께 적용되는 팀 설정</h3>
          <dl>
            <Fact label="팀 분당 한도">
              {team.requests_per_minute.toLocaleString('ko-KR')}회 · {shortNumber(team.tokens_per_minute)} 토큰
            </Fact>
            <Fact label="예산 초과 시">{ON_LIMIT[team.on_limit]}</Fact>
          </dl>
          {error && (
            <p role="alert" className="notice danger">
              {error}
            </p>
          )}
          <button className="primary" disabled={isSending}>
            키 발급
          </button>
        </section>
      </form>
      {issued && (
        <Issued
          {...issued}
          alias={aliases[0] ?? 'prism-fast'}
          claudeAlias="prism-auto"
          codexAlias="prism-auto"
          onClose={onBack}
        />
      )}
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

/** 발급한 키와 바로 써 볼 수 있는 호출·도구 연결 예시. 실수로 닫지 않게 Esc로는 닫히지 않는다 */
function Issued({
  secret,
  isLimited,
  alias,
  claudeAlias,
  codexAlias,
  onClose,
}: {
  secret: string
  isLimited: boolean
  alias: string
  claudeAlias: string
  codexAlias: string
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [tool, setTool] = useState<ToolKind>('claude')
  const [os, setOs] = useState<OsKind>(defaultOs)
  const [gatewayUrl, setGatewayUrl] = useState(defaultGatewayUrl)
  const [copied, setCopied] = useState<'setup' | 'reset' | null>(null)

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  const command = buildSetupCommand(tool, os, {
    gatewayUrl,
    apiKey: secret,
    claudeAlias,
    codexAlias,
    chatAlias: alias,
  })
  const resetCommand = buildResetCommand(tool, os)

  async function copyText(kind: 'setup' | 'reset', text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(kind)
      window.setTimeout(() => setCopied((cur) => (cur === kind ? null : cur)), 2000)
    } catch {
      // 클립보드 권한이 막혀 있으면 사용자가 코드 블록에서 직접 복사할 수 있다
    }
  }

  return (
    <dialog ref={dialog} className="issued" onClose={onClose} onKeyDown={(event) => event.key === 'Escape' && event.preventDefault()} aria-labelledby="key-title">
      <Secret secret={secret} onClose={() => dialog.current?.close()}>
        {!isLimited && (
          <p role="alert" className="notice danger policy-warn">
            키는 발급했지만 분당 한도를 저장하지 못해 기본값이 적용돼요.
          </p>
        )}
        <div className="issued-setup-card">
          <div>
            <h3>Windows 원클릭 연결 프로그램 (추천)</h3>
            <p className="small muted">prism-setup.exe를 실행해 "Prism 키로 연결"에 위 키를 붙여넣으면 Claude Code와 Codex CLI가 자동으로 Prism(prism-auto)에 연결돼요.</p>
          </div>
          <a className="button primary" href={SETUP_DOWNLOAD_URL} download={SETUP_FILENAME}>
            <Download size={16} aria-hidden /> prism-setup.exe 다운로드
          </a>
        </div>
        <div className="issued-tools-head">
          <h3>터미널 명령어로 직접 연결</h3>
          <div className="tabs" role="group" aria-label="연결 대상">
            <button type="button" aria-pressed={tool === 'claude'} onClick={() => setTool('claude')}>
              Claude Code
            </button>
            <button type="button" aria-pressed={tool === 'codex'} onClick={() => setTool('codex')}>
              Codex CLI
            </button>
            <button type="button" aria-pressed={tool === 'curl'} onClick={() => setTool('curl')}>
              curl
            </button>
          </div>
        </div>
        {tool !== 'curl' && (
          <div className="issued-tools-bar">
            <label className="small muted">
              Gateway 주소
              <input value={gatewayUrl} onChange={(e) => setGatewayUrl(e.target.value)} />
            </label>
            <div className="tabs" role="group" aria-label="운영체제">
              <button type="button" aria-pressed={os === 'windows'} onClick={() => setOs('windows')}>
                Windows
              </button>
              <button type="button" aria-pressed={os === 'unix'} onClick={() => setOs('unix')}>
                macOS · Linux
              </button>
            </div>
          </div>
        )}
        <p className="small muted">
          {tool === 'claude'
            ? '터미널에 붙여넣기 한 번이면 ~/.claude/settings.json에 Prism 주소와 키가 자동 설정돼요.'
            : tool === 'codex'
              ? '터미널에 붙여넣으면 ~/.codex/config.toml에 Prism이 연결돼요. 기존 ChatGPT 로그인 상태라면 codex logout을 먼저 실행하세요.'
              : 'OpenAI 호환 API로 바로 호출하는 예시예요.'}
        </p>
        <div className="issued-code-wrap">
          <pre className="small">{command}</pre>
          <button type="button" className="issued-copy" onClick={() => void copyText('setup', command)}>
            {copied === 'setup' ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
            {copied === 'setup' ? '복사됨' : '명령어 복사'}
          </button>
        </div>
        {resetCommand && (
          <details className="issued-reset small">
            <summary className="muted">연결 해제(원복) 명령어 보기</summary>
            <div className="issued-code-wrap">
              <pre className="small">{resetCommand}</pre>
              <button type="button" className="issued-copy" onClick={() => void copyText('reset', resetCommand)}>
                {copied === 'reset' ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
                {copied === 'reset' ? '복사됨' : '복사'}
              </button>
            </div>
          </details>
        )}
      </Secret>
    </dialog>
  )
}
