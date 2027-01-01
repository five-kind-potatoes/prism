import { type FormEvent, useState } from 'react'
import { consoleApi, type LoginSettings, type Social, type SocialConnection as Connection } from './consoleApi'
import { useSend } from './KeyPage'
import { Failure, SecretInput, SecretSaved, TestResult } from './LoginSettingsPage'
import { loginTest } from './login'
import { SOCIAL_NAMES } from './socials'

const REGISTER: Record<Social, string> = {
  google: 'https://console.cloud.google.com/auth/clients',
  microsoft: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
}

/** 구글이나 마이크로소프트 로그인의 연결 정보. isFirst는 화면을 연 뒤 아직 바꾼 것이 없다는 뜻이다 */
export function SocialForm({ name, settings, isFirst, onChange }: { name: Social; settings: LoginSettings; isFirst: boolean; onChange: (settings: LoginSettings) => void }) {
  const saved = settings.socials[name]
  const isGoogle = name === 'google'
  const [clientId, setClientId] = useState(saved.client_id ?? '')
  const [company, setCompany] = useState(saved.company ?? '')
  const [isPersonal, setIsPersonal] = useState(saved.is_personal_allowed)
  const [secret, setSecret] = useState('')
  const [isSecretOpen, setIsSecretOpen] = useState(!saved.has_secret)
  const { isSending, error, setError, send } = useSend()
  const isChanged = clientId.trim() !== (saved.client_id ?? '') || company.trim() !== (saved.company ?? '') || isPersonal !== saved.is_personal_allowed || secret.trim() !== ''
  function save(event: FormEvent) {
    event.preventDefault()
    if (!clientId.trim() || (isSecretOpen && !saved.has_secret && !secret.trim()) || (!company.trim() && !isPersonal)) return setError('필수 항목 입력 필요.')
    const connection: Connection = { client_id: clientId.trim(), company: company.trim(), is_personal_allowed: isPersonal }
    if (secret.trim()) connection.client_secret = secret.trim()
    void send(async () => onChange(await consoleApi.setSocial(name, connection)))
  }
  const test = () => void send(async () => location.assign((await consoleApi.startSocialTest(name)).url))
  return (
    <form className="login-connection" onSubmit={save} onChange={() => setError('')}>
      <a href={REGISTER[name]} target="_blank" rel="noreferrer">
        {SOCIAL_NAMES[name]} 앱 등록 화면 열기
      </a>
      <label>
        {isGoogle ? '클라이언트 ID (Client ID)' : '애플리케이션 ID (Client ID)'}
        <input value={clientId} maxLength={500} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => setClientId(event.target.value)} />
      </label>
      {isSecretOpen ? <SecretInput value={secret} isFocused={saved.has_secret} onChange={setSecret} onError={setError} /> : <SecretSaved onOpen={() => setIsSecretOpen(true)} />}
      <label>
        {isGoogle ? '회사 도메인 (Google Workspace)' : '테넌트 ID (디렉터리 ID)'}
        <input value={company} maxLength={253} placeholder={isGoogle ? 'company.com' : '00000000-0000-0000-0000-000000000000'} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(event) => setCompany(event.target.value)} />
      </label>
      {isGoogle && (
        <label className="check">
          <input type="checkbox" checked={isPersonal} onChange={(event) => setIsPersonal(event.target.checked)} />
          <span>개인 Gmail 허용</span>
        </label>
      )}
      {isPersonal && <p className="notice warn">개인 Gmail은 회사에서 정지 불가. 퇴사 시 사용자관리에서 계정 중지 필요.</p>}
      {isChanged && saved.is_on && <p className="notice warn">저장 시 {SOCIAL_NAMES[name]} 로그인 중지. 연결 시험 재실행 필요.</p>}
      <Failure error={error} />
      {!isChanged && saved.client_id && <TestResult name={SOCIAL_NAMES[name]} testedAt={saved.tested_at} hasFailed={isFirst && loginTest?.from === name && !loginTest.isPassed} />}
      <div className="actions">
        <button type="button" disabled={isSending || isChanged || !saved.client_id} title={isChanged ? '저장 후 시험 가능' : undefined} onClick={test}>
          연결 시험
        </button>
        <button type="submit" className="primary" disabled={isSending || !isChanged}>
          저장
        </button>
      </div>
    </form>
  )
}
