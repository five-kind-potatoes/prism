import { ChevronLeft, LogOut, Plus, UserRound } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { type Column, SortTable } from '../src/SortTable'
import { type Company, type Consent, LEAVES, PEOPLE, storeKey } from './data'
import type { Page } from './main'

const COMPANY = '정글컴퍼니'
const term = (days: number) => (days === 365 ? '1년' : `${days}일`)
type Part = { key: 'safety' | 'training'; title: string; rows: [name: string, text: ReactNode][] }
const titleOf = (c: Company) => (c.prompt === 'raw' ? '보안 확인을 위한 질문 저장' : 'AI 품질 평가를 위한 질문 저장')
/** 정책 값으로 채운 동의 내용 */
function partsOf(c: Company): Part[] {
  const isRaw = c.prompt === 'raw'
  const parts: Part[] = [
    {
      key: 'safety',
      title: titleOf(c),
      rows: [
        ['목적', isRaw ? '개인정보나 회사 기밀이 밖으로 나갔는지 확인하고, 보안 사고가 나면 원인을 조사합니다.' : 'AI 답변의 품질을 평가하고 어떤 일에 AI를 쓰는지 분석합니다.'],
        ['항목', isRaw ? '질문 원문, 이름, 사번, 부서, 질문한 시각, 사용한 모델' : '뜻만 남기고 바꿔 쓴 문장, 품질 점수, 질문한 날짜, 사용한 모델'],
        ['보관 기간', <strong key="t">저장한 날부터 {term(isRaw ? c.rawDays : c.rewrittenDays)}. 기간이 지나면 바로 지웁니다.</strong>],
        ['거부할 권리', '동의하지 않을 수 있습니다. 불이익은 없고, 질문을 저장하지 않습니다.'],
      ],
    },
  ]
  if (c.training)
    parts.push({
      key: 'training',
      title: '보안 AI 학습에 이용',
      rows: [
        ['목적', '회사 안에서 쓰는 보안 AI를 학습시키고 정확도를 평가합니다.'],
        ['항목', isRaw ? '뜻만 남기고 바꿔 쓴 문장, 보안 판단 결과' : '뜻만 남기고 바꿔 쓴 문장, 품질 점수, 보안 판단 결과'],
        ['보관 기간', <strong key="t">저장한 날부터 1년. 기간이 지나면 바로 지웁니다.</strong>],
        ['거부할 권리', '동의하지 않을 수 있습니다. 불이익은 없고, 질문을 학습에 쓰지 않습니다.'],
      ],
    })
  return parts
}

/** 직원에게 보이는 동의서. onPick이 없으면 보기만 한다 */
export function ConsentForm({ company, picked, onPick }: { company: Company; picked?: Partial<Consent>; onPick?: (key: Part['key'], value: boolean) => void }) {
  return (
    <div className="cs-form">
      <p>{COMPANY}는 직원이 AI에 보낸 질문을 아래와 같이 저장하고 이용하려고 합니다. 항목마다 따로 선택할 수 있으며, 동의하지 않아도 AI를 똑같이 쓸 수 있습니다.</p>
      {partsOf(company).map((part, i) => (
        <section key={part.key}>
          <h3>
            {i + 1}. {part.title} <span className="co-kind">선택</span>
          </h3>
          <dl>
            {part.rows.map(([name, text]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>
          <div className="cs-answer" role="radiogroup" aria-label={part.title}>
            {([['동의함', true], ['동의하지 않음', false]] as const).map(([name, value]) => (
              <label key={name}>
                <input type="radio" name={part.key} disabled={!onPick} checked={picked?.[part.key] === value} onChange={() => onPick?.(part.key, value)} />
                {name}
              </label>
            ))}
          </div>
        </section>
      ))}
      <section>
        <h3>함께 알려 드립니다</h3>
        <ul>
          {company.prompt === 'raw' ? (
            <>
              <li>주민등록번호, 여권번호, 운전면허번호, 외국인등록번호는 저장하기 전에 지웁니다.</li>
              <li>AI의 답변은 저장하지 않습니다.</li>
              <li>질문은 암호화해 저장하고, 보안 관리자만 볼 수 있습니다.</li>
              <li>동의는 내 정보에서 언제든 철회할 수 있습니다. 철회하면 저장한 질문을 바로 지웁니다.</li>
            </>
          ) : (
            <>
              <li>회사 안에 있는 AI가 이름, 회사, 금액, 날짜를 빼고 새 문장으로 바꿔 씁니다. 이 일에는 외부 AI를 쓰지 않으며, 원문은 바꿔 쓴 뒤 바로 지웁니다.</li>
              <li>예: "한빛전자 김민수 과장에게 3억 2천만 원 견적 지연 사과 메일 써줘"는 "거래처에 견적 지연을 사과하는 메일 써줘"로 저장합니다.</li>
              <li>회사 기밀로 보이는 질문은 바꿔 쓴 문장도 저장하지 않습니다.</li>
              <li>AI의 답변은 품질 점수를 매길 때만 쓰고 저장하지 않습니다.</li>
              <li>동의는 내 정보에서 언제든 철회할 수 있고, 그 뒤의 질문은 저장하지 않습니다. 이미 저장한 문장은 누구의 것인지 남기지 않아 골라서 지울 수 없으며, 보관 기간이 지나면 지웁니다.</li>
            </>
          )}
          <li>목적, 항목, 보관 기간이 바뀌면 다시 동의를 받습니다.</li>
          <li>이름, 부서, 질문한 시각, 모델, 비용은 서비스 운영과 예산 관리를 위해 동의와 관계없이 기록합니다.</li>
          <li>문의: 법무·보안팀 (개인정보 보호 담당)</li>
        </ul>
      </section>
    </div>
  )
}

type Row = { id: number; team: string; all: number; yes: number; no: number }
const COLUMNS: Column<Row>[] = [
  { name: '부서', value: (r) => r.team, show: (r) => <b>{r.team}</b> },
  { name: '직원', value: (r) => r.all, show: (r) => `${r.all}명` },
  { name: '동의', value: (r) => r.yes, show: (r) => `${r.yes}명` },
  { name: '동의 안 함', value: (r) => r.no, show: (r) => `${r.no}명` },
  { name: '아직', value: (r) => r.all - r.yes - r.no, show: (r) => `${r.all - r.yes - r.no}명` },
]
export const answerOf = (state: Page['state']) => (state.consent?.of === storeKey(state.company) ? state.consent : undefined)

/** 관리자가 보는 동의서와 동의 현황 */
export function ConsentPage({ state }: Page) {
  const isOn = state.company.prompt !== 'none'
  const mine = answerOf(state)
  const rows = LEAVES.map(({ id, name }): Row => ({ id, team: name, all: PEOPLE[id], yes: id === 3 && mine?.safety ? 1 : 0, no: id === 3 && mine?.safety === false ? 1 : 0 }))
  return (
    <div className="pol">
      <section className="card pol-head" aria-label="직원 동의서">
        <div className="pol-title">
          <a className="pol-back" href="#company">
            <ChevronLeft size={18} aria-hidden /> 전사 정책
          </a>
          <h2>직원 동의서</h2>
          <span className="cs-draft">초안, 법률 검토 전</span>
          <a className="cs-go" href="#employee">
            직원 로그인 화면 보기
          </a>
        </div>
      </section>
      <div className="cs-two">
        <section className="card" aria-label="동의서">
          <h2>동의서</h2>
          <div className="cs-paper" tabIndex={0} role="region" aria-label="동의서 내용">
            {isOn ? <ConsentForm company={state.company} /> : <p className="muted home-empty">프롬프트 저장 안 함, 동의서 없음</p>}
          </div>
        </section>
        <div className="cs-side">
          <section className="card" aria-label="동의 현황">
            <h2>동의 현황</h2>
            {isOn ? <SortTable rows={rows} columns={COLUMNS} keyOf={(r) => String(r.id)} /> : <p className="muted home-empty">저장 정책이 켜지면 집계</p>}
          </section>
          <section className="card" aria-label="법률 검토할 것">
            <h2>법률 검토할 것</h2>
            <ul className="cs-list">
              {state.company.prompt === 'raw' ? (
                <>
                  <li>질문에 적힌 고객 등 다른 사람의 개인정보는 직원 동의로 저장 불가</li>
                  <li>건강, 노조 등 민감정보는 따로 동의 필요</li>
                </>
              ) : (
                <>
                  <li>바꿔 쓴 문장을 누구인지 알아볼 수 없는 정보로 볼 수 있는지</li>
                  <li>철회해도 이미 저장한 문장은 골라 지울 수 없는 점</li>
                </>
              )}
              <li>직원이 부담 없이 거절할 수 있는지</li>
            </ul>
          </section>
          <section className="card" aria-label="구현할 것">
            <h2>구현할 것</h2>
            <ul className="cs-list">
              {state.company.prompt === 'raw' ? (
                <li>주민등록번호 등 고유번호를 저장 전에 삭제, 철회 때 저장한 질문 삭제</li>
              ) : (
                <li>사내 AI로 품질 점수를 매기고 바꿔 쓰기, 저장 전에 가드레일로 다시 검사</li>
              )}
              <li>동의 시각과 동의서 내용 보관</li>
              <li>동의를 확인할 수 없는 Prism 키 요청은 저장 안 함</li>
            </ul>
          </section>
        </div>
      </div>
    </div>
  )
}

/** 직원이 보는 화면: 로그인, 동의창, 챗봇, 내 정보 */
export function Employee({ state, setConsent }: { state: Page['state']; setConsent: (consent?: Consent) => void }) {
  const [step, setStep] = useState<'login' | 'ask' | 'chat' | 'me'>('login')
  const [picked, setPicked] = useState<Partial<Consent>>({})
  const isOn = state.company.prompt !== 'none'
  const mine = answerOf(state)
  const needs: Part['key'][] = state.company.training ? ['safety', 'training'] : ['safety']
  const isReady = needs.every((key) => picked[key] !== undefined)
  const save = () => {
    setConsent({ of: storeKey(state.company), safety: picked.safety!, training: picked.training ?? false, at: '방금' })
    setStep('chat')
  }
  const again = () => {
    setPicked(mine ? { safety: mine.safety, training: mine.training } : {})
    setStep('ask')
  }
  const status = !isOn ? '저장 안 함' : !mine ? '정하지 않음, 저장 안 함' : mine.safety ? '동의함, 저장 중' : '동의하지 않음, 저장 안 함'
  return (
    <div className="em">
      <div className="em-bar">
        <span>직원 화면 시안</span>
        <a href="#consent">관리자 화면으로</a>
      </div>
      {step === 'login' && (
        <main className="em-center">
          <section className="card em-login">
            <b className="em-logo">{COMPANY}</b>
            <h1>AI 챗봇</h1>
            <p className="muted">회사 계정 로그인</p>
            <button className="primary" onClick={() => (isOn && !mine ? again() : setStep('chat'))}>
              회사 계정으로 로그인
            </button>
            <p className="muted">예시 직원: 인사팀 김하늘</p>
          </section>
        </main>
      )}
      {step === 'ask' && (
        <main className="em-center">
          <section className="card em-ask" aria-labelledby="ask-title">
            <h1 id="ask-title">개인정보 수집·이용 동의서</h1>
            <div className="em-paper" tabIndex={0} role="region" aria-label="동의서 내용">
              <ConsentForm company={state.company} picked={picked} onPick={(key, value) => setPicked({ ...picked, [key]: value })} />
            </div>
            <div className="em-actions">
              <button onClick={() => setStep('chat')}>나중에 정하기</button>
              <button className="primary" disabled={!isReady} onClick={save}>
                선택 완료
              </button>
            </div>
          </section>
        </main>
      )}
      {(step === 'chat' || step === 'me') && (
        <div className="em-chat">
          <aside>
            <b>{COMPANY}</b>
            <button onClick={() => setStep('chat')}>
              <Plus size={16} aria-hidden /> 새 대화
            </button>
            <span className="em-space" />
            <button aria-pressed={step === 'me'} onClick={() => setStep('me')}>
              <UserRound size={16} aria-hidden /> 내 정보
            </button>
            <button onClick={() => setStep('login')}>
              <LogOut size={16} aria-hidden /> 로그아웃
            </button>
          </aside>
          <main>
            {step === 'chat' ? (
              <div className="em-hello">
                <h1>무엇을 도와드릴까요?</h1>
                <div className="em-input muted">질문 입력</div>
                <p className="muted">질문 저장: {status}</p>
              </div>
            ) : (
              <section className="card em-me">
                <h1>내 정보</h1>
                <ul className="pol-rows">
                  <li>
                    <span>김하늘</span>
                    <b>인사팀</b>
                  </li>
                  <li>
                    <span>{titleOf(state.company)}</span>
                    <b>{status}</b>
                  </li>
                  {isOn && state.company.training && (
                    <li>
                      <span>보안 AI 학습에 이용</span>
                      <b>{!mine ? '정하지 않음' : mine.training ? '동의함' : '동의하지 않음'}</b>
                    </li>
                  )}
                </ul>
                {isOn && (
                  <div className="em-actions">
                    {(mine?.safety || mine?.training) && <button onClick={() => setConsent({ ...mine, safety: false, training: false, at: '방금' })}>모두 철회</button>}
                    <button className="primary" onClick={again}>
                      동의서 보기·바꾸기
                    </button>
                  </div>
                )}
              </section>
            )}
          </main>
        </div>
      )}
    </div>
  )
}
