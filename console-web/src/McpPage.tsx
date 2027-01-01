import { Check, Copy, Pencil, Plug, Plus, RefreshCw, Search, ShieldAlert, ShieldCheck, Trash2, X } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import {
  type AgentRunDetail,
  consoleApi,
  type McpAuthType,
  type McpCredentialScope,
  type McpPreset,
  type McpServer,
} from './consoleApi'
import { exactTime, timeLabel } from './format'
import { useSend } from './KeyPage'
import { useLoad, Waiting } from './load'
import { can } from './login'
import { defaultGatewayUrl } from './toolSetup'

export const MCP_PAGE = 'AI 모델관리/MCP 게이트웨이'

type Tab = 'servers' | 'permissions' | 'logs' | 'connect'

const STATUS_META: Record<string, { text: string; cls: string }> = {
  ok: { text: '완료', cls: 'login-passed' },
  blocked_permission: { text: '권한 차단', cls: 'request-rejected' },
  blocked_guardrail: { text: '민감정보 차단', cls: 'request-rejected' },
  upstream_error: { text: '서버 오류', cls: 'request-rejected' },
  timeout: { text: '시간 초과', cls: 'step-90' },
  invalid_request: { text: '잘못된 요청', cls: 'request-canceled' },
}

const GATEWAY_BASE = (import.meta.env.VITE_GATEWAY_URL || defaultGatewayUrl()).replace(/\/+$/, '')

const PRESET_CATEGORIES: { id: string; label: string }[] = [
  { id: 'all', label: '전체' },
  { id: 'dev', label: '개발·코드' },
  { id: 'collab', label: '협업·지식' },
  { id: 'infra', label: '운영·인프라·DB' },
  { id: 'biz', label: 'CS·영업·재무' },
  { id: 'internal', label: '시연·직접입력' },
]

const AUTH_MODE_BADGE: Record<McpPreset['auth_mode'], string> = {
  no_auth: '무인증 바로 연결',
  api_token: '토큰 즉시 연동',
  oauth_or_token: 'OAuth/원격 토큰',
}

const SCOPE_LABELS: Record<McpCredentialScope, string> = {
  shared: '공용 계정',
  per_user_oauth: '직원 OAuth 2.1',
  per_user_token: '직원 개인 토큰',
}

async function loadMcpAll() {
  const [presets, servers, permissions, teams, keys] = await Promise.all([
    consoleApi.mcpPresets(),
    consoleApi.mcpServers(),
    consoleApi.mcpPermissions(),
    consoleApi.teams(),
    can('key.view') ? consoleApi.keys().catch(() => []) : Promise.resolve([]),
  ])
  return { presets, servers, permissions, teams, keys }
}

async function loadMcpLogsAndRuns() {
  const [logs, runs] = await Promise.all([consoleApi.mcpLogs(40), consoleApi.agentRuns(20)])
  return { logs, runs }
}

function formatPii(counts: Record<string, number> | null | undefined): string {
  if (!counts) return ''
  return Object.entries(counts)
    .map(([k, v]) => `${k} ${v}건`)
    .join(', ')
}

export function McpPage() {
  const [tab, setTab] = useState<Tab>('servers')
  const loaded = useLoad(loadMcpAll)
  const logsLoaded = useLoad(loadMcpLogsAndRuns)
  const { isSending, error, send } = useSend()
  const canEdit = can('model.edit')

  const [notice, setNotice] = useState<string | null>(null)
  const [syncingId, setSyncingId] = useState<number | null>(null)
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null)

  // 서버 등록/편집 다이얼로그
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingServer, setEditingServer] = useState<McpServer | null>(null)
  const [presetCategory, setPresetCategory] = useState<string>('all')
  const [presetQuery, setPresetQuery] = useState('')
  const [presetId, setPresetId] = useState<string>('github')

  const [name, setName] = useState('github')
  const [displayName, setDisplayName] = useState('GitHub Remote MCP')
  const [description, setDescription] = useState('')
  const [url, setUrl] = useState('https://api.githubcopilot.com/mcp/')
  const [authType, setAuthType] = useState<McpAuthType>('bearer')
  const [authHeaderName, setAuthHeaderName] = useState('Authorization')
  const [credentialScope, setCredentialScope] = useState<McpCredentialScope>('shared')
  const [oauthClientId, setOauthClientId] = useState('')
  const [oauthClientSecret, setOauthClientSecret] = useState('')
  const [oauthScopes, setOauthScopes] = useState('')
  const [token, setToken] = useState('')
  const [extraHeadersText, setExtraHeadersText] = useState('')
  const [createDefaultPerm, setCreateDefaultPerm] = useState(true)
  const [recommendedDenied, setRecommendedDenied] = useState<string[]>([])
  const [formError, setFormError] = useState<string | null>(null)

  // 권한 추가 폼
  const [permServerId, setPermServerId] = useState<string>('')
  const [permTeamId, setPermTeamId] = useState<string>('')
  const [permKeyId, setPermKeyId] = useState<string>('')
  const [permAllowed, setPermAllowed] = useState<string>('')
  const [permDenied, setPermDenied] = useState<string>('')

  // 에이전트 작업 상세
  const [selectedRun, setSelectedRun] = useState<AgentRunDetail | null>(null)
  const [loadingRunId, setLoadingRunId] = useState<string | null>(null)

  useEffect(() => {
    const el = dialogRef.current
    if (!el) return
    if (dialogOpen && !el.open) el.showModal()
    else if (!dialogOpen && el.open) el.close()
  }, [dialogOpen])

  const data = loaded.data
  const selectedPreset = data?.presets.find((p) => p.id === presetId)
  const selectedPermServer = data?.servers.find((s) => String(s.id) === permServerId)

  function applyPreset(preset: McpPreset) {
    setPresetId(preset.id)
    setName(preset.name)
    setDisplayName(preset.display_name)
    setDescription(preset.description)
    setUrl(preset.url)
    setAuthType(preset.auth_type)
    setAuthHeaderName(preset.auth_header_name || 'Authorization')
    setCredentialScope(preset.auth_mode === 'oauth_or_token' ? 'per_user_oauth' : 'shared')
    setOauthClientId('')
    setOauthClientSecret('')
    setOauthScopes('')
    setToken('')
    setExtraHeadersText(
      Object.keys(preset.extra_headers || {}).length > 0 ? JSON.stringify(preset.extra_headers) : '',
    )
    setRecommendedDenied(preset.recommended_denied_tools || [])
    setFormError(null)
  }

  function openCreateDialog() {
    setEditingServer(null)
    setPresetCategory('all')
    setPresetQuery('')
    setCreateDefaultPerm(true)
    const first = data?.presets.find((p) => p.id === 'github') ?? data?.presets[0]
    if (first) applyPreset(first)
    setDialogOpen(true)
  }

  function openEditDialog(srv: McpServer) {
    setEditingServer(srv)
    setName(srv.name)
    setDisplayName(srv.display_name)
    setDescription(srv.description)
    setUrl(srv.url)
    setAuthType(srv.auth_type)
    setAuthHeaderName(srv.auth_header_name || 'Authorization')
    setCredentialScope(srv.credential_scope || 'shared')
    setOauthClientId(srv.oauth_client_id || '')
    setOauthClientSecret('')
    setOauthScopes(srv.oauth_scopes || '')
    setToken('')
    setExtraHeadersText(
      Object.keys(srv.extra_headers || {}).length > 0 ? JSON.stringify(srv.extra_headers) : '',
    )
    setFormError(null)
    setDialogOpen(true)
  }

  function submitServer(event: FormEvent) {
    event.preventDefault()
    let extraHeaders: Record<string, string> = {}
    if (extraHeadersText.trim()) {
      try {
        extraHeaders = JSON.parse(extraHeadersText)
      } catch {
        setFormError('추가 헤더는 올바른 JSON 객체 형식이어야 합니다. 예: {"X-MCP-Toolsets": "repos,issues"}')
        return
      }
    }
    setFormError(null)
    void send(async () => {
      if (editingServer) {
        const updated = await consoleApi.updateMcpServer(editingServer.id, {
          display_name: displayName.trim(),
          description: description.trim(),
          url: url.trim(),
          auth_type: authType,
          auth_header_name: authHeaderName.trim() || 'Authorization',
          credential_scope: credentialScope,
          oauth_client_id: credentialScope === 'per_user_oauth' ? oauthClientId.trim() : undefined,
          oauth_client_secret:
            credentialScope === 'per_user_oauth' && oauthClientSecret.trim()
              ? oauthClientSecret.trim()
              : undefined,
          oauth_scopes: credentialScope === 'per_user_oauth' ? oauthScopes.trim() : undefined,
          token: credentialScope === 'shared' && authType !== 'none' && token.trim() ? token.trim() : undefined,
          extra_headers: extraHeaders,
        })
        setDialogOpen(false)
        setNotice(`'${updated.display_name}' 설정을 저장했습니다. '동기화'를 눌러 연결 상태를 확인해 주세요.`)
      } else {
        const created = await consoleApi.createMcpServer({
          name: name.trim(),
          display_name: displayName.trim(),
          description: description.trim(),
          url: url.trim(),
          auth_type: credentialScope === 'shared' ? authType : 'bearer',
          auth_header_name: authHeaderName.trim() || 'Authorization',
          credential_scope: credentialScope,
          oauth_client_id: credentialScope === 'per_user_oauth' && oauthClientId.trim() ? oauthClientId.trim() : undefined,
          oauth_client_secret:
            credentialScope === 'per_user_oauth' && oauthClientSecret.trim()
              ? oauthClientSecret.trim()
              : undefined,
          oauth_scopes: credentialScope === 'per_user_oauth' ? oauthScopes.trim() : '',
          token: credentialScope === 'shared' && authType !== 'none' && token.trim() ? token.trim() : undefined,
          extra_headers: extraHeaders,
          enabled: true,
          create_default_permission: createDefaultPerm,
          denied_tools: createDefaultPerm ? recommendedDenied : [],
        })
        setDialogOpen(false)
        setNotice(
          createDefaultPerm
            ? `'${created.display_name}' 서버와 전사 기본 권한 정책을 함께 등록했습니다.`
            : `'${created.display_name}' 서버를 등록했습니다.`,
        )
      }
      setToken('')
      loaded.retry()
    })
  }

  function syncServer(srv: McpServer) {
    setNotice(null)
    setSyncingId(srv.id)
    void send(async () => {
      try {
        const synced = await consoleApi.syncMcpServer(srv.id)
        setNotice(`'${synced.display_name}'에서 도구 ${synced.cached_tools.length}개를 동기화했습니다.`)
        loaded.retry()
      } finally {
        setSyncingId(null)
      }
    })
  }

  function toggleServer(srv: McpServer) {
    void send(async () => {
      await consoleApi.updateMcpServer(srv.id, { enabled: !srv.enabled })
      loaded.retry()
    })
  }

  function removeServer(srv: McpServer) {
    if (!confirm(`'${srv.display_name}' (${srv.name}) MCP 서버를 삭제할까요? 연결된 권한 정책도 함께 삭제됩니다.`)) return
    void send(async () => {
      await consoleApi.deleteMcpServer(srv.id)
      setNotice(`'${srv.display_name}' 서버를 삭제했습니다.`)
      loaded.retry()
    })
  }

  function submitPermission(event: FormEvent) {
    event.preventDefault()
    if (!permServerId) return
    const splitList = (raw: string) =>
      raw
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean)
    void send(async () => {
      await consoleApi.createMcpPermission({
        server_id: Number(permServerId),
        team_id: permTeamId ? Number(permTeamId) : null,
        api_key_id: permKeyId ? Number(permKeyId) : null,
        allowed_tools: splitList(permAllowed),
        denied_tools: splitList(permDenied),
        enabled: true,
      })
      setPermAllowed('')
      setPermDenied('')
      setNotice('접근 권한 정책을 추가했습니다.')
      loaded.retry()
    })
  }

  async function openRun(runId: string) {
    setLoadingRunId(runId)
    try {
      const detail = await consoleApi.agentRun(runId)
      setSelectedRun(detail)
    } finally {
      setLoadingRunId(null)
    }
  }

  function copySnippet(key: string, text: string) {
    navigator.clipboard?.writeText(text)
    setCopiedCmd(key)
    setTimeout(() => setCopiedCmd(null), 1800)
  }

  const activeServers = data?.servers.filter((s) => s.enabled).length ?? 0
  const totalTools = data?.servers.reduce((acc, s) => acc + (s.enabled ? s.cached_tools.length : 0), 0) ?? 0
  const activePerms = data?.permissions.filter((p) => p.enabled).length ?? 0
  const recentCalls = logsLoaded.data?.logs.length ?? 0
  const blockedCalls = logsLoaded.data?.logs.filter((l) => l.status.startsWith('blocked_')).length ?? 0

  const filteredPresets = (data?.presets ?? []).filter((p) => {
    if (presetCategory !== 'all' && p.category !== presetCategory) return false
    const q = presetQuery.trim().toLowerCase()
    if (!q) return true
    return `${p.display_name} ${p.name} ${p.description} ${p.category_label}`.toLowerCase().includes(q)
  })

  const claudeCmd = `claude mcp add --transport http prism ${GATEWAY_BASE}/mcp --header "Authorization: Bearer <PRISM_KEY>"`
  const codexToml = `[mcp_servers.prism]\nurl = "${GATEWAY_BASE}/mcp"\nhttp_headers = { Authorization = "Bearer <PRISM_KEY>" }`

  return (
    <div className="mcp-page">
      {/* 상단 요약 KPI 바 */}
      <dl className="card summary">
        <div>
          <dt>등록된 MCP 서버</dt>
          <dd>
            {data ? `${data.servers.length}개` : '-'}
            <div className="note">사용 중 {activeServers}개</div>
          </dd>
        </div>
        <div>
          <dt>동기화된 활성 도구</dt>
          <dd>
            {data ? `${totalTools}개` : '-'}
            <div className="note">POST /mcp 통합 노출</div>
          </dd>
        </div>
        <div>
          <dt>접근 권한 정책</dt>
          <dd>
            {data ? `${data.permissions.length}개` : '-'}
            <div className="note">활성 정책 {activePerms}개</div>
          </dd>
        </div>
        <div>
          <dt>최근 MCP 호출</dt>
          <dd>
            {logsLoaded.data ? `${recentCalls}건` : '-'}
            <div className="note">{blockedCalls > 0 ? `차단 ${blockedCalls}건 포함` : '보안 정책 정상 동작'}</div>
          </dd>
        </div>
      </dl>

      {/* 네이티브 탭 + 주요 액션 바 */}
      <div className="mcp-toolbar">
        <div className="tabs" role="tablist" aria-label="MCP 게이트웨이 화면 전환">
          <button type="button" aria-pressed={tab === 'servers'} onClick={() => setTab('servers')}>
            MCP 서버 ({data?.servers.length ?? 0})
          </button>
          <button type="button" aria-pressed={tab === 'permissions'} onClick={() => setTab('permissions')}>
            접근 권한 ({data?.permissions.length ?? 0})
          </button>
          <button
            type="button"
            aria-pressed={tab === 'logs'}
            onClick={() => {
              setTab('logs')
              logsLoaded.retry()
            }}
          >
            호출 · 에이전트 기록
          </button>
          <button type="button" aria-pressed={tab === 'connect'} onClick={() => setTab('connect')}>
            외부 도구 연결
          </button>
        </div>

        {canEdit && (
          <button type="button" className="primary" onClick={openCreateDialog}>
            <Plus size={15} /> 새 MCP 서버 등록
          </button>
        )}
      </div>

      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {notice && <p className="notice">{notice}</p>}

      {(!data || loaded.error) && <Waiting {...loaded} />}

      {/* 탭 1: 등록된 MCP 서버 */}
      {data && tab === 'servers' && (
        <section className="card">
          <div className="card-head">
            <div>
              <h2>등록된 MCP 서버</h2>
              <p className="small muted">
                도구는 <code>&lt;서버이름&gt;__&lt;도구이름&gt;</code> 형식으로 사내 채팅·에이전트와 Claude Code에 노출됩니다.
              </p>
            </div>
            <button type="button" onClick={() => loaded.retry()}>
              <RefreshCw size={14} /> 새로고침
            </button>
          </div>

          {data.servers.length === 0 ? (
            <div className="empty">
              <p className="muted">등록된 MCP 서버가 없습니다. 우측 상단 ‘새 MCP 서버 등록’으로 GitHub·Notion·사내 MCP를 추가해 보세요.</p>
            </div>
          ) : (
            <div className="mcp-table-wrap">
              <table className="mcp-table">
                <thead>
                  <tr>
                    <th className="mcp-col-server">서버</th>
                    <th className="mcp-col-url">주소 · 인증</th>
                    <th className="mcp-col-tools">동기화된 도구</th>
                    <th className="mcp-col-status">상태</th>
                    <th className="mcp-col-actions">작업</th>
                  </tr>
                </thead>
                <tbody>
                  {data.servers.map((srv) => (
                    <tr key={srv.id}>
                      <td>
                        <div className="mcp-server-title">
                          <b>{srv.display_name}</b>
                          <code className="tag">{srv.name}</code>
                        </div>
                        {srv.description && <p className="small muted mcp-desc">{srv.description}</p>}
                      </td>
                      <td>
                        <code className="small mcp-url" title={srv.url}>
                          {srv.url}
                        </code>
                        <div className="small muted" style={{ marginTop: 4 }}>
                          <span className="tag" style={{ marginRight: 6 }}>{SCOPE_LABELS[srv.credential_scope || 'shared']}</span>
                          {srv.credential_scope === 'per_user_oauth'
                            ? '직원별 OAuth 로그인'
                            : srv.credential_scope === 'per_user_token'
                              ? '직원별 개인 토큰'
                              : srv.auth_type === 'none'
                                ? '인증 없음'
                                : `${srv.auth_type === 'bearer' ? 'Bearer' : srv.auth_header_name} · ${srv.has_token ? '토큰 저장됨' : '토큰 미입력'}`}
                        </div>
                      </td>
                      <td>
                        <div>
                          <b>{srv.cached_tools.length}개</b>
                          {srv.last_synced_at && <span className="small muted"> · {timeLabel(srv.last_synced_at)}</span>}
                        </div>
                        {srv.last_sync_error && <div className="small over">{srv.last_sync_error}</div>}
                        {srv.cached_tools.length > 0 && (
                          <div className="mcp-tool-chips">
                            {srv.cached_tools.slice(0, 3).map((t) => (
                              <span key={t.name} className="mcp-chip" title={t.description || t.name}>
                                {t.name}
                              </span>
                            ))}
                            {srv.cached_tools.length > 3 && (
                              <span className="mcp-chip">+{srv.cached_tools.length - 3}개</span>
                            )}
                          </div>
                        )}
                      </td>
                      <td>
                        <span className={`status mcp-status ${srv.enabled ? 'login-passed' : 'request-canceled'}`}>
                          {srv.enabled ? '사용 중' : '중지'}
                        </span>
                      </td>
                      <td>
                        {canEdit && (
                          <div className="mcp-actions">
                            <button
                              type="button"
                              disabled={isSending}
                              onClick={() => syncServer(srv)}
                              title="업스트림 MCP 서버에서 도구 목록 다시 가져오기"
                            >
                              <RefreshCw size={12} /> {syncingId === srv.id ? '동기화 중' : '동기화'}
                            </button>
                            <button
                              type="button"
                              className="icon"
                              disabled={isSending}
                              onClick={() => openEditDialog(srv)}
                              title="주소·토큰 수정"
                              aria-label={`${srv.display_name} 수정`}
                            >
                              <Pencil size={14} />
                            </button>
                            <button type="button" disabled={isSending} onClick={() => toggleServer(srv)}>
                              {srv.enabled ? '중지' : '켜기'}
                            </button>
                            <button
                              type="button"
                              className="icon"
                              disabled={isSending}
                              onClick={() => removeServer(srv)}
                              title="삭제"
                              aria-label={`${srv.display_name} 삭제`}
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* 탭 2: 접근 권한 정책 */}
      {data && tab === 'permissions' && (
        <>
          <section className="card">
            <div className="card-head">
              <div>
                <h2>MCP 접근 권한 정책</h2>
                <p className="small muted">키 정책 &gt; 팀 정책 &gt; 전사 정책 순으로 적용되며, 차단 도구가 항상 우선합니다.</p>
              </div>
            </div>
            {data.permissions.length === 0 ? (
              <div className="empty">
                <p className="muted">등록된 권한 정책이 없습니다. 정책이 없는 서버는 기본적으로 모든 키에서 차단됩니다.</p>
              </div>
            ) : (
              <div className="mcp-table-wrap">
                <table className="mcp-table">
                  <thead>
                    <tr>
                      <th style={{ width: '24%' }}>MCP 서버</th>
                      <th style={{ width: '16%' }}>적용 대상</th>
                      <th style={{ width: '22%' }}>허용 도구</th>
                      <th style={{ width: '20%' }}>차단 도구</th>
                      <th style={{ width: '76px' }}>상태</th>
                      <th style={{ width: '124px' }}>작업</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.permissions.map((perm) => (
                      <tr key={perm.id}>
                        <td>
                          <div className="mcp-server-title">
                            <b>{perm.server_display_name}</b>
                            <code className="tag">{perm.server_name}</code>
                          </div>
                        </td>
                        <td className="small">
                          {perm.api_key_name
                            ? `${perm.team_name} · ${perm.api_key_name}`
                            : perm.team_name
                              ? `팀: ${perm.team_name}`
                              : '전사 공용'}
                        </td>
                        <td className="small">
                          {perm.allowed_tools.length === 0 ? (
                            <span className="muted">전체 허용</span>
                          ) : (
                            <div className="mcp-tool-chips">
                              {perm.allowed_tools.map((t) => (
                                <span key={t} className="mcp-chip">
                                  {t}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="small">
                          {perm.denied_tools.length === 0 ? (
                            <span className="muted">없음</span>
                          ) : (
                            <div className="mcp-tool-chips">
                              {perm.denied_tools.map((t) => (
                                <span key={t} className="status request-rejected">
                                  {t}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td>
                          <span className={`status mcp-status ${perm.enabled ? 'login-passed' : 'request-canceled'}`}>
                            {perm.enabled ? '허용' : '차단'}
                          </span>
                        </td>
                        <td>
                          {canEdit && (
                            <div className="mcp-actions">
                              <button
                                type="button"
                                disabled={isSending}
                                onClick={() =>
                                  void send(async () => {
                                    await consoleApi.updateMcpPermission(perm.id, { enabled: !perm.enabled })
                                    loaded.retry()
                                  })
                                }
                              >
                                {perm.enabled ? '끄기' : '켜기'}
                              </button>
                              <button
                                type="button"
                                className="icon"
                                disabled={isSending}
                                onClick={() =>
                                  void send(async () => {
                                    await consoleApi.deleteMcpPermission(perm.id)
                                    loaded.retry()
                                  })
                                }
                                title="삭제"
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {canEdit && (
            <section className="card">
              <div className="card-head">
                <h2>새 접근 권한 정책 추가</h2>
              </div>
              <form onSubmit={submitPermission} className="mcp-page">
                <div className="mcp-form-grid">
                  <label>
                    <span className="small">MCP 서버</span>
                    <select value={permServerId} onChange={(e) => setPermServerId(e.target.value)} required>
                      <option value="">서버 선택...</option>
                      {data.servers.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.display_name} ({s.name})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    <span className="small">적용 팀 (비우면 전사 공용)</span>
                    <select
                      value={permTeamId}
                      onChange={(e) => {
                        setPermTeamId(e.target.value)
                        setPermKeyId('')
                      }}
                    >
                      <option value="">전사 공용</option>
                      {data.teams.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    <span className="small">특정 Prism 키 (선택)</span>
                    <select value={permKeyId} onChange={(e) => setPermKeyId(e.target.value)} disabled={!permTeamId}>
                      <option value="">팀 전체 키</option>
                      {data.keys
                        .filter((k) => String(k.team_id) === permTeamId)
                        .map((k) => (
                          <option key={k.id} value={k.id}>
                            {k.name}
                          </option>
                        ))}
                    </select>
                  </label>
                  <div />
                  <label>
                    <span className="small">허용 도구 (쉼표 구분, 비우면 전체 허용)</span>
                    <input value={permAllowed} onChange={(e) => setPermAllowed(e.target.value)} placeholder="예: read_customer_emails, get_order" />
                  </label>
                  <label>
                    <span className="small">차단 도구 (쉼표 구분, 허용보다 우선)</span>
                    <input value={permDenied} onChange={(e) => setPermDenied(e.target.value)} placeholder="예: cancel_order, send_email, delete_file" />
                  </label>
                </div>

                {selectedPermServer && selectedPermServer.cached_tools.length > 0 && (
                  <div className="small muted">
                    클릭해 차단 목록에 추가:
                    <div className="mcp-tool-chips" style={{ marginTop: 6 }}>
                      {selectedPermServer.cached_tools.map((t) => (
                        <button
                          key={t.name}
                          type="button"
                          style={{ height: 26, padding: '0 8px', fontSize: 11 }}
                          onClick={() =>
                            setPermDenied((prev) =>
                              prev
                                .split(',')
                                .map((s) => s.trim())
                                .includes(t.name)
                                ? prev
                                : prev
                                  ? `${prev}, ${t.name}`
                                  : t.name,
                            )
                          }
                        >
                          + {t.name}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div>
                  <button type="submit" className="primary" disabled={isSending || !permServerId}>
                    권한 정책 추가
                  </button>
                </div>
              </form>
            </section>
          )}
        </>
      )}

      {/* 탭 3: 호출 · 에이전트 기록 */}
      {tab === 'logs' && (
        <>
          {(!logsLoaded.data || logsLoaded.error) && <Waiting {...logsLoaded} />}
          {logsLoaded.data && (
            <>
              <section className="card">
                <div className="card-head">
                  <div>
                    <h2>에이전트 작업 기록 (run_id 단위)</h2>
                    <p className="small muted">작업 행을 클릭하면 해당 작업의 LLM + MCP 통합 타임라인과 비용이 열립니다.</p>
                  </div>
                  <button type="button" onClick={() => logsLoaded.retry()}>
                    <RefreshCw size={14} /> 새로고침
                  </button>
                </div>

                {logsLoaded.data.runs.length === 0 ? (
                  <div className="empty">
                    <p className="muted">아직 기록된 에이전트 작업이 없습니다. 사내 앱에서 MCP 도구를 켜고 질문하면 여기에 모입니다.</p>
                  </div>
                ) : (
                  <div className="mcp-table-wrap">
                    <table className="mcp-table">
                      <thead>
                        <tr>
                          <th style={{ width: '24%' }}>작업 ID</th>
                          <th style={{ width: '20%' }}>팀 · 직원</th>
                          <th style={{ width: '18%' }}>호출 수</th>
                          <th style={{ width: '16%' }}>보안</th>
                          <th style={{ width: '10%' }}>총 비용</th>
                          <th style={{ width: '12%' }}>시각</th>
                        </tr>
                      </thead>
                      <tbody>
                        {logsLoaded.data.runs.map((run) => (
                          <tr
                            key={run.run_id}
                            className="mcp-run-row"
                            aria-selected={selectedRun?.summary.run_id === run.run_id}
                            onClick={() => void openRun(run.run_id)}
                          >
                            <td>
                              <code className="tag">{run.run_id}</code>
                              {loadingRunId === run.run_id && <span className="small muted"> 불러오는 중...</span>}
                            </td>
                            <td className="small">
                              {run.team}
                              {run.employee ? ` · ${run.employee}` : run.user_id ? ` · ${run.user_id}` : ''}
                            </td>
                            <td className="small">
                              LLM {run.llm_calls}회 · MCP {run.mcp_calls}회
                            </td>
                            <td className="small">
                              {run.blocked_calls > 0 && <span className="status request-rejected">차단 {run.blocked_calls}</span>}{' '}
                              {run.masked_calls > 0 && <span className="status rail-mask">마스킹 {run.masked_calls}</span>}
                              {run.blocked_calls === 0 && run.masked_calls === 0 && <span className="muted">정상</span>}
                            </td>
                            <td className="small">${Number(run.total_cost_usd).toFixed(5)}</td>
                            <td className="small muted" title={exactTime(run.started_at)}>
                              {timeLabel(run.started_at)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {selectedRun && (
                  <div className="mcp-timeline">
                    <div className="card-head">
                      <h3>
                        작업 타임라인 <code className="tag">{selectedRun.summary.run_id}</code>
                      </h3>
                      <span className="small muted">
                        LLM {selectedRun.summary.llm_calls}회 · MCP {selectedRun.summary.mcp_calls}회 · 총 $
                        {Number(selectedRun.summary.total_cost_usd).toFixed(5)}
                      </span>
                    </div>
                    <ol className="steps">
                      {selectedRun.events.map((ev) => {
                        const bad = ev.status !== 'ok' && ev.status !== '200'
                        return (
                          <li key={`${ev.kind}-${ev.id}`} className={bad ? 'stopped' : 'done'}>
                            {bad ? <ShieldAlert size={14} /> : <Check size={14} />}
                            <div className="small">
                              <b>
                                {ev.kind === 'llm'
                                  ? `LLM · ${ev.model_alias}${ev.provider_model ? ` (${ev.provider_model})` : ''}`
                                  : `MCP · ${ev.server_name}__${ev.tool_name}`}
                              </b>
                              <span className="muted">
                                {' '}
                                · {ev.latency_ms}ms
                                {ev.cost_usd ? ` · $${Number(ev.cost_usd).toFixed(5)}` : ''}
                              </span>
                              {bad && <span className="status request-rejected" style={{ marginLeft: 8 }}>{ev.status}</span>}
                              {ev.personal_info && (
                                <span className="status rail-mask" style={{ marginLeft: 8 }}>
                                  민감정보 {formatPii(ev.personal_info)}
                                </span>
                              )}
                            </div>
                          </li>
                        )
                      })}
                    </ol>
                  </div>
                )}
              </section>

              <section className="card">
                <div className="card-head">
                  <h2>최근 MCP 도구 호출 로그</h2>
                </div>
                {logsLoaded.data.logs.length === 0 ? (
                  <div className="empty">
                    <p className="muted">최근 MCP 도구 호출 기록이 없습니다.</p>
                  </div>
                ) : (
                  <div className="mcp-table-wrap">
                    <table className="mcp-table">
                      <thead>
                        <tr>
                          <th style={{ width: '13%' }}>시각</th>
                          <th style={{ width: '18%' }}>팀 · 직원</th>
                          <th style={{ width: '29%' }}>도구</th>
                          <th style={{ width: '13%' }}>결과</th>
                          <th style={{ width: '17%' }}>개인정보 탐지</th>
                          <th style={{ width: '10%' }}>시간</th>
                        </tr>
                      </thead>
                      <tbody>
                        {logsLoaded.data.logs.map((log) => {
                          const st = STATUS_META[log.status] ?? { text: log.status, cls: 'request-canceled' }
                          return (
                            <tr key={log.id}>
                              <td className="small muted" title={exactTime(log.created_at)}>
                                {timeLabel(log.created_at)}
                              </td>
                              <td className="small">
                                {log.team} · {log.employee || log.user_id || log.service}
                              </td>
                              <td>
                                <code className="tag">
                                  {log.server_name}__{log.tool_name}
                                </code>
                                {log.run_id && <div className="small muted" style={{ marginTop: 2 }}>run: {log.run_id}</div>}
                              </td>
                              <td>
                                <span className={`status mcp-status ${st.cls}`}>
                                  {st.cls === 'request-rejected' ? <ShieldAlert size={12} /> : <ShieldCheck size={12} />} {st.text}
                                </span>
                              </td>
                              <td className="small">
                                {log.personal_info ? (
                                  <span className="status rail-mask">{formatPii(log.personal_info)}</span>
                                ) : (
                                  <span className="muted">-</span>
                                )}
                              </td>
                              <td className="small muted">{log.latency_ms}ms</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          )}
        </>
      )}

      {/* 탭 4: 외부 코딩 도구 연결 안내 */}
      {tab === 'connect' && (
        <section className="card">
          <div className="card-head">
            <div>
              <h2>외부 코딩 도구 연결 (Claude Code · Codex)</h2>
              <p className="small muted">직원 PC에 GitHub·Notion 원본 토큰을 배포하지 않고 Prism 키 하나로 모든 MCP 서버를 통제합니다.</p>
            </div>
          </div>
          <div className="mcp-code-grid">
            <div className="mcp-code-box">
              <div className="row">
                <b>Claude Code</b>
                <button type="button" onClick={() => copySnippet('claude', claudeCmd)}>
                  {copiedCmd === 'claude' ? <Check size={13} /> : <Copy size={13} />} {copiedCmd === 'claude' ? '복사됨' : '복사'}
                </button>
              </div>
              <pre className="mcp-code">{claudeCmd}</pre>
            </div>
            <div className="mcp-code-box">
              <div className="row">
                <b>Codex CLI (~/.codex/config.toml)</b>
                <button type="button" onClick={() => copySnippet('codex', codexToml)}>
                  {copiedCmd === 'codex' ? <Check size={13} /> : <Copy size={13} />} {copiedCmd === 'codex' ? '복사됨' : '복사'}
                </button>
              </div>
              <pre className="mcp-code">{codexToml}</pre>
            </div>
          </div>
        </section>
      )}

      {/* 새 MCP 서버 등록 / 기존 서버 편집 모달 */}
      <dialog ref={dialogRef} className="mcp-dialog" onCancel={() => setDialogOpen(false)}>
        <div className="card-head">
          <h2>{editingServer ? `MCP 서버 수정 · ${editingServer.name}` : `새 MCP 서버 등록 (카탈로그 ${data?.presets.length ?? 0}종)`}</h2>
          <button type="button" className="icon" onClick={() => setDialogOpen(false)} aria-label="닫기">
            <X size={16} />
          </button>
        </div>

        <form onSubmit={submitServer} className="mcp-page">
          {!editingServer && data && (
            <>
              <div className="mcp-toolbar">
                <div className="tabs">
                  {PRESET_CATEGORIES.map((cat) => (
                    <button
                      key={cat.id}
                      type="button"
                      aria-pressed={presetCategory === cat.id}
                      onClick={() => setPresetCategory(cat.id)}
                    >
                      {cat.label}
                    </button>
                  ))}
                </div>
                <div className="rail-find" style={{ width: 200 }}>
                  <Search size={14} />
                  <input
                    value={presetQuery}
                    onChange={(e) => setPresetQuery(e.target.value)}
                    placeholder="MCP 검색..."
                    aria-label="MCP 카탈로그 검색"
                  />
                </div>
              </div>

              <div className="mcp-preset-grid">
                {filteredPresets.map((p) => {
                  const alreadyAdded = Boolean(p.name && data.servers.some((s) => s.name === p.name))
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className="mcp-preset-btn"
                      aria-pressed={presetId === p.id}
                      onClick={() => applyPreset(p)}
                    >
                      <span className="mcp-preset-head">
                        <b className="small" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <Plug size={12} /> {p.display_name || '직접 입력'}
                        </b>
                        {alreadyAdded && <span className="tag">등록됨</span>}
                      </span>
                      <span className="small muted">
                        {p.category_label} · {AUTH_MODE_BADGE[p.auth_mode]}
                      </span>
                    </button>
                  )
                })}
              </div>

              {selectedPreset && (
                <p className="small muted">
                  {selectedPreset.description}
                  {selectedPreset.recommended_denied_tools.length > 0 && (
                    <> · 권장 차단 도구: <code>{selectedPreset.recommended_denied_tools.join(', ')}</code></>
                  )}
                </p>
              )}
            </>
          )}

          {formError && (
            <p role="alert" className="notice danger">
              {formError}
            </p>
          )}

          <div className="mcp-form-grid">
            <label>
              <span className="small">서버 슬러그 (네임스페이스)</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={Boolean(editingServer)}
                placeholder="github, notion, ops"
                required
              />
            </label>
            <label>
              <span className="small">표시 이름</span>
              <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="GitHub Remote MCP" required />
            </label>
            <label className="mcp-span-2">
              <span className="small">Streamable HTTP 주소</span>
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://api.githubcopilot.com/mcp/" required />
            </label>
            <label>
              <span className="small">계정 인증 범위</span>
              <select value={credentialScope} onChange={(e) => setCredentialScope(e.target.value as McpCredentialScope)}>
                <option value="shared">공용 계정 (관리자가 토큰 1개 관리 / 무인증)</option>
                <option value="per_user_oauth">직원별 OAuth 2.1 자동 연결 (Notion·Linear·Figma 등)</option>
                <option value="per_user_token">직원별 개인 토큰 (직원 각자 본인 PAT 등록)</option>
              </select>
            </label>
            {credentialScope === 'shared' ? (
              <label>
                <span className="small">인증 방식</span>
                <select value={authType} onChange={(e) => setAuthType(e.target.value as McpAuthType)}>
                  <option value="none">인증 없음</option>
                  <option value="bearer">Bearer 토큰 (Authorization)</option>
                  <option value="header">커스텀 헤더</option>
                </select>
              </label>
            ) : (
              <div className="small muted" style={{ alignSelf: 'end', paddingBottom: 8 }}>
                {credentialScope === 'per_user_oauth'
                  ? '직원이 사내 앱에서 OAuth 로그인 버튼으로 본인 계정을 연결합니다.'
                  : '직원이 사내 앱에서 본인 개인 토큰(PAT)을 직접 암호화 저장합니다.'}
              </div>
            )}
            {credentialScope === 'shared' && authType === 'header' && (
              <label className="mcp-span-2">
                <span className="small">인증 헤더 이름</span>
                <input value={authHeaderName} onChange={(e) => setAuthHeaderName(e.target.value)} placeholder="DD-API-KEY" />
              </label>
            )}
            {credentialScope === 'shared' && authType !== 'none' && (
              <label className="mcp-span-2">
                <span className="small">
                  공용 업스트림 토큰 (암호화 저장){editingServer?.has_token ? ' · 비워 두면 기존 토큰 유지' : ''}
                </span>
                <input
                  type="password"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder={editingServer ? '새 토큰을 입력할 때만 적으세요' : selectedPreset?.token_hint || '토큰 입력'}
                />
              </label>
            )}
            {credentialScope === 'per_user_oauth' && (
              <>
                <label>
                  <span className="small">OAuth Client ID (선택 · DCR 지원 시 비워 둠)</span>
                  <input value={oauthClientId} onChange={(e) => setOauthClientId(e.target.value)} placeholder="비워 두면 자동 등록(DCR) 사용" />
                </label>
                <label>
                  <span className="small">OAuth Client Secret (선택){editingServer?.has_oauth_secret ? ' · 저장됨' : ''}</span>
                  <input type="password" value={oauthClientSecret} onChange={(e) => setOauthClientSecret(e.target.value)} placeholder="사전 등록 앱일 때만 입력" />
                </label>
              </>
            )}
            <label>
              <span className="small">설명</span>
              <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="이 MCP 서버가 제공하는 도구 설명" />
            </label>
            <label>
              <span className="small">추가 헤더 (JSON, 선택)</span>
              <input value={extraHeadersText} onChange={(e) => setExtraHeadersText(e.target.value)} placeholder='{"X-MCP-Toolsets": "repos,issues"}' />
            </label>
          </div>

          {!editingServer && (
            <label className="mcp-check">
              <input
                type="checkbox"
                checked={createDefaultPerm}
                onChange={(e) => setCreateDefaultPerm(e.target.checked)}
              />
              <span className="small">
                등록 시 전사 기본 권한 정책 함께 생성
                {recommendedDenied.length > 0 ? ` (위험 도구 자동 차단: ${recommendedDenied.join(', ')})` : ''}
              </span>
            </label>
          )}

          <div className="mcp-actions">
            <button type="button" onClick={() => setDialogOpen(false)}>
              취소
            </button>
            <button type="submit" className="primary" disabled={isSending}>
              {editingServer ? '변경 저장' : 'MCP 서버 등록'}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  )
}
