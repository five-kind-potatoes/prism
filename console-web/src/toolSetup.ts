export type ToolKind = 'claude' | 'codex' | 'curl'
export type OsKind = 'windows' | 'unix'

export const SETUP_DOWNLOAD_URL = '/downloads/prism-setup.exe'
export const SETUP_FILENAME = 'prism-setup.exe'

export interface SetupParams {
  gatewayUrl: string
  apiKey: string
  claudeAlias: string
  codexAlias: string
  chatAlias: string
}

/** 현재 접속한 주소에 맞춰 기본 Prism Gateway 주소를 추측한다 */
export function defaultGatewayUrl(): string {
  if (typeof window === 'undefined') return 'http://localhost:8002'
  const { hostname, protocol, origin } = window.location
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return 'http://localhost:8002'
  }
  if (hostname.startsWith('console.')) {
    return `${protocol}//api.${hostname.slice('console.'.length)}`
  }
  return origin
}

export function defaultOs(): OsKind {
  if (typeof navigator === 'undefined') return 'windows'
  return /win/i.test(navigator.userAgent) ? 'windows' : 'unix'
}

function cleanBase(url: string): string {
  return (url.trim() || 'http://localhost:8002').replace(/\/+$/, '').replace(/\/v1$/, '')
}

function escapePsSingle(s: string): string {
  return s.replace(/'/g, "''")
}

function escapeShSingle(s: string): string {
  return s.replace(/'/g, `'\\''`)
}

export function buildSetupCommand(tool: ToolKind, os: OsKind, params: SetupParams): string {
  const base = cleanBase(params.gatewayUrl)
  const key = params.apiKey.trim() || '발급한_키'

  if (tool === 'curl') {
    return `curl ${base}/v1/chat/completions \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${params.chatAlias}",
    "messages": [{"role": "user", "content": "안녕하세요"}]
  }'`
  }

  if (tool === 'claude') {
    const model = params.claudeAlias || 'prism-auto'
    if (os === 'windows') {
      const b = escapePsSingle(base)
      const k = escapePsSingle(key)
      const m = escapePsSingle(model)
      return `$d="$HOME\\.claude"; New-Item -ItemType Directory -Force $d | Out-Null; $f="$d\\settings.json"; $j=if(Test-Path $f){Get-Content $f -Raw | ConvertFrom-Json}else{[pscustomobject]@{}}; if(-not $j.env){$j | Add-Member -NotePropertyName env -NotePropertyValue ([pscustomobject]@{})}; foreach($kv in @{ANTHROPIC_BASE_URL='${b}';ANTHROPIC_AUTH_TOKEN='${k}';ANTHROPIC_MODEL='${m}';ANTHROPIC_DEFAULT_HAIKU_MODEL='${m}';ANTHROPIC_DEFAULT_SONNET_MODEL='${m}';ANTHROPIC_DEFAULT_OPUS_MODEL='${m}';CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY='1'}.GetEnumerator()){$j.env | Add-Member -Force -NotePropertyName $kv.Key -NotePropertyValue $kv.Value}; $j | Add-Member -Force -NotePropertyName model -NotePropertyValue '${m}'; $j | Add-Member -Force -NotePropertyName availableModels -NotePropertyValue @('${m}'); $j | ConvertTo-Json -Depth 10 | Set-Content -Encoding UTF8 $f; Write-Host "Claude Code가 Prism(${b})에 연결되었습니다."`
    }
    const b = escapeShSingle(base)
    const k = escapeShSingle(key)
    const m = escapeShSingle(model)
    return `python3 -c 'import json,os,pathlib; p=pathlib.Path.home()/".claude"/"settings.json"; p.parent.mkdir(parents=True,exist_ok=True); d=json.loads(p.read_text()) if p.exists() else {}; e=d.setdefault("env",{}); e.update({"ANTHROPIC_BASE_URL":"${b}","ANTHROPIC_AUTH_TOKEN":"${k}","ANTHROPIC_MODEL":"${m}","ANTHROPIC_DEFAULT_HAIKU_MODEL":"${m}","ANTHROPIC_DEFAULT_SONNET_MODEL":"${m}","ANTHROPIC_DEFAULT_OPUS_MODEL":"${m}","CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY":"1"}); d["model"]="${m}"; d["availableModels"]=["${m}"]; p.write_text(json.dumps(d,indent=2,ensure_ascii=False)+"\\n"); print("Claude Code가 Prism에 연결되었습니다.")'`
  }

  // Codex CLI (http_headers로 인증해 환경변수 재시작 없이 바로 동작)
  const model = params.codexAlias
  const v1 = `${base}/v1`
  if (os === 'windows') {
    const u = escapePsSingle(v1)
    const k = escapePsSingle(key)
    const m = escapePsSingle(model)
    return `$d="$HOME\\.codex"; New-Item -ItemType Directory -Force $d | Out-Null; $f="$d\\config.toml"; if(Test-Path $f){Copy-Item $f "$f.bak" -Force}; @("model = \`"${m}\`"","model_provider = \`"prism\`"","","[model_providers.prism]","name = \`"Prism Gateway\`"","base_url = \`"${u}\`"","wire_api = \`"responses\`"","http_headers = { \`"Authorization\`" = \`"Bearer ${k}\`" }") | Set-Content -Encoding UTF8 $f; Write-Host "Codex CLI가 Prism(${u})에 연결되었습니다."`
  }
  const u = escapeShSingle(v1)
  const k = escapeShSingle(key)
  const m = escapeShSingle(model)
  return `python3 -c 'import pathlib,shutil; p=pathlib.Path.home()/".codex"/"config.toml"; p.parent.mkdir(parents=True,exist_ok=True); (shutil.copy2(p,str(p)+".bak") if p.exists() else None); p.write_text("model = \\"${m}\\"\\nmodel_provider = \\"prism\\"\\n\\n[model_providers.prism]\\nname = \\"Prism Gateway\\"\\nbase_url = \\"${u}\\"\\nwire_api = \\"responses\\"\\nhttp_headers = { \\"Authorization\\" = \\"Bearer ${k}\\" }\\n"); print("Codex CLI 설정 완료")'`
}

export function buildResetCommand(tool: ToolKind, os: OsKind): string {
  if (tool === 'claude') {
    if (os === 'windows') {
      return `$f="$HOME\\.claude\\settings.json"; if(Test-Path $f){$j=Get-Content $f -Raw | ConvertFrom-Json; if($j.env){foreach($k in 'ANTHROPIC_BASE_URL','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_MODEL','ANTHROPIC_DEFAULT_HAIKU_MODEL','ANTHROPIC_DEFAULT_SONNET_MODEL','ANTHROPIC_DEFAULT_OPUS_MODEL','CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY'){$j.env.PSObject.Properties.Remove($k)}}; $j | ConvertTo-Json -Depth 10 | Set-Content -Encoding UTF8 $f; Write-Host "Claude Code Prism 연결을 해제했습니다."}`
    }
    return `python3 -c 'import json,pathlib; p=pathlib.Path.home()/".claude"/"settings.json"; d=json.loads(p.read_text()) if p.exists() else {}; e=d.get("env",{}); [e.pop(k,None) for k in ("ANTHROPIC_BASE_URL","ANTHROPIC_AUTH_TOKEN","ANTHROPIC_MODEL","ANTHROPIC_DEFAULT_HAIKU_MODEL","ANTHROPIC_DEFAULT_SONNET_MODEL","ANTHROPIC_DEFAULT_OPUS_MODEL","CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY")]; p.write_text(json.dumps(d,indent=2,ensure_ascii=False)+"\\n"); print("Claude Code Prism 연결을 해제했습니다.")'`
  }
  if (tool === 'codex') {
    if (os === 'windows') {
      return `$f="$HOME\\.codex\\config.toml"; if(Test-Path "$f.bak"){Move-Item "$f.bak" $f -Force}elseif(Test-Path $f){Remove-Item $f}; Write-Host "Codex CLI Prism 연결을 해제했습니다."`
    }
    return `p="$HOME/.codex/config.toml"; if [ -f "$p.bak" ]; then mv "$p.bak" "$p"; else rm -f "$p"; fi; echo "Codex CLI Prism 연결을 해제했습니다."`
  }
  return ''
}
