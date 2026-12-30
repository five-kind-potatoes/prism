import { Check, CheckCircle2, Copy, Loader2, Terminal, X, XCircle } from "lucide-react";
import { useMemo, useState } from "react";

type ToolKind = "claude" | "codex";
type OsKind = "windows" | "unix";

interface CodingToolModalProps {
  open: boolean;
  aliases: string[];
  onClose: () => void;
}

function defaultGatewayUrl(): string {
  if (typeof window === "undefined") return "http://localhost:8002";
  const { hostname, origin } = window.location;
  if (hostname === "localhost" || hostname === "127.0.0.1") {
    return "http://localhost:8002";
  }
  return origin;
}

function defaultOs(): OsKind {
  if (typeof navigator === "undefined") return "windows";
  return /win/i.test(navigator.userAgent) ? "windows" : "unix";
}

function cleanBase(url: string): string {
  return (url.trim() || "http://localhost:8002").replace(/\/+$/, "").replace(/\/v1$/, "");
}

function escapePsSingle(s: string): string {
  return s.replace(/'/g, "''");
}

function escapeShSingle(s: string): string {
  return s.replace(/'/g, `'\\''`);
}

function buildCommand(tool: ToolKind, os: OsKind, gatewayUrl: string, apiKey: string, modelAlias: string): string {
  const base = cleanBase(gatewayUrl);
  const key = apiKey.trim() || "발급받은_PRISM_키";
  const model = modelAlias.trim() || (tool === "claude" ? "prism-smart" : "prism-fast");

  if (tool === "claude") {
    if (os === "windows") {
      const b = escapePsSingle(base);
      const k = escapePsSingle(key);
      const m = escapePsSingle(model);
      return `$d="$HOME\\.claude"; New-Item -ItemType Directory -Force $d | Out-Null; $f="$d\\settings.json"; $j=if(Test-Path $f){Get-Content $f -Raw | ConvertFrom-Json}else{[pscustomobject]@{}}; if(-not $j.env){$j | Add-Member -NotePropertyName env -NotePropertyValue ([pscustomobject]@{})}; foreach($kv in @{ANTHROPIC_BASE_URL='${b}';ANTHROPIC_AUTH_TOKEN='${k}';ANTHROPIC_MODEL='${m}';ANTHROPIC_DEFAULT_HAIKU_MODEL='${m}';ANTHROPIC_DEFAULT_SONNET_MODEL='${m}';ANTHROPIC_DEFAULT_OPUS_MODEL='${m}';CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY='1'}.GetEnumerator()){$j.env | Add-Member -Force -NotePropertyName $kv.Key -NotePropertyValue $kv.Value}; $j | ConvertTo-Json -Depth 10 | Set-Content -Encoding UTF8 $f; Write-Host "Claude Code가 Prism(${b})에 연결되었습니다."`;
    }
    const b = escapeShSingle(base);
    const k = escapeShSingle(key);
    const m = escapeShSingle(model);
    return `python3 -c 'import json,pathlib; p=pathlib.Path.home()/".claude"/"settings.json"; p.parent.mkdir(parents=True,exist_ok=True); d=json.loads(p.read_text()) if p.exists() else {}; e=d.setdefault("env",{}); e.update({"ANTHROPIC_BASE_URL":"${b}","ANTHROPIC_AUTH_TOKEN":"${k}","ANTHROPIC_MODEL":"${m}","ANTHROPIC_DEFAULT_HAIKU_MODEL":"${m}","ANTHROPIC_DEFAULT_SONNET_MODEL":"${m}","ANTHROPIC_DEFAULT_OPUS_MODEL":"${m}","CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY":"1"}); p.write_text(json.dumps(d,indent=2,ensure_ascii=False)+"\\n"); print("Claude Code가 Prism에 연결되었습니다.")'`;
  }

  const v1 = `${base}/v1`;
  if (os === "windows") {
    const u = escapePsSingle(v1);
    const k = escapePsSingle(key);
    const m = escapePsSingle(model);
    return `$d="$HOME\\.codex"; New-Item -ItemType Directory -Force $d | Out-Null; $f="$d\\config.toml"; if(Test-Path $f){Copy-Item $f "$f.bak" -Force}; @("model = \`"${m}\`"","model_provider = \`"prism\`"","","[model_providers.prism]","name = \`"Prism Gateway\`"","base_url = \`"${u}\`"","wire_api = \`"responses\`"","http_headers = { \`"Authorization\`" = \`"Bearer ${k}\`" }") | Set-Content -Encoding UTF8 $f; Write-Host "Codex CLI가 Prism(${u})에 연결되었습니다."`;
  }
  const u = escapeShSingle(v1);
  const k = escapeShSingle(key);
  const m = escapeShSingle(model);
  return `python3 -c 'import pathlib,shutil; p=pathlib.Path.home()/".codex"/"config.toml"; p.parent.mkdir(parents=True,exist_ok=True); (shutil.copy2(p,str(p)+".bak") if p.exists() else None); p.write_text("model = \\"${m}\\"\\nmodel_provider = \\"prism\\"\\n\\n[model_providers.prism]\\nname = \\"Prism Gateway\\"\\nbase_url = \\"${u}\\"\\nwire_api = \\"responses\\"\\nhttp_headers = { \\"Authorization\\" = \\"Bearer ${k}\\" }\\n"); print("Codex CLI 설정 완료")'`;
}

function buildResetCommand(tool: ToolKind, os: OsKind): string {
  if (tool === "claude") {
    if (os === "windows") {
      return `$f="$HOME\\.claude\\settings.json"; if(Test-Path $f){$j=Get-Content $f -Raw | ConvertFrom-Json; if($j.env){foreach($k in 'ANTHROPIC_BASE_URL','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_MODEL','ANTHROPIC_DEFAULT_HAIKU_MODEL','ANTHROPIC_DEFAULT_SONNET_MODEL','ANTHROPIC_DEFAULT_OPUS_MODEL','CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY'){$j.env.PSObject.Properties.Remove($k)}}; $j | ConvertTo-Json -Depth 10 | Set-Content -Encoding UTF8 $f; Write-Host "Claude Code Prism 연결을 해제했습니다."}`;
    }
    return `python3 -c 'import json,pathlib; p=pathlib.Path.home()/".claude"/"settings.json"; d=json.loads(p.read_text()) if p.exists() else {}; e=d.get("env",{}); [e.pop(k,None) for k in ("ANTHROPIC_BASE_URL","ANTHROPIC_AUTH_TOKEN","ANTHROPIC_MODEL","ANTHROPIC_DEFAULT_HAIKU_MODEL","ANTHROPIC_DEFAULT_SONNET_MODEL","ANTHROPIC_DEFAULT_OPUS_MODEL","CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY")]; p.write_text(json.dumps(d,indent=2,ensure_ascii=False)+"\\n"); print("Claude Code Prism 연결을 해제했습니다.")'`;
  }
  if (os === "windows") {
    return `$f="$HOME\\.codex\\config.toml"; if(Test-Path "$f.bak"){Move-Item "$f.bak" $f -Force}elseif(Test-Path $f){Remove-Item $f}; Write-Host "Codex CLI Prism 연결을 해제했습니다."`;
  }
  return `p="$HOME/.codex/config.toml"; if [ -f "$p.bak" ]; then mv "$p.bak" "$p"; else rm -f "$p"; fi; echo "Codex CLI Prism 연결을 해제했습니다."`;
}

export function CodingToolModal({ open, aliases, onClose }: CodingToolModalProps) {
  const usableAliases = useMemo(
    () => aliases.filter((a) => a && a !== "prism-auto"),
    [aliases],
  );
  const [tool, setTool] = useState<ToolKind>("claude");
  const [os, setOs] = useState<OsKind>(defaultOs);
  const [gatewayUrl, setGatewayUrl] = useState(defaultGatewayUrl);
  const [apiKey, setApiKey] = useState("");
  const [selectedAlias, setSelectedAlias] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<
    { ok: true; team: string; service: string } | { ok: false; message: string } | null
  >(null);
  const [copied, setCopied] = useState<"setup" | "reset" | null>(null);

  if (!open) return null;

  const effectiveAlias =
    selectedAlias ||
    usableAliases.find((a) => (tool === "claude" ? a.includes("claude") || a.includes("smart") : a.includes("codex") || a.includes("fast"))) ||
    usableAliases[0] ||
    (tool === "claude" ? "prism-smart" : "prism-fast");

  const setupCmd = buildCommand(tool, os, gatewayUrl, apiKey, effectiveAlias);
  const resetCmd = buildResetCommand(tool, os);

  const handleVerifyKey = async () => {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      setVerifyResult({ ok: false, message: "관리자 콘솔에서 발급받은 Prism 키를 입력해 주세요." });
      return;
    }
    setVerifying(true);
    setVerifyResult(null);
    try {
      const resp = await fetch("/v1/key", {
        headers: { Authorization: `Bearer ${trimmed}` },
      });
      const data = (await resp.json().catch(() => ({}))) as {
        team?: string;
        service?: string;
        error?: { message?: string };
      };
      if (!resp.ok || !data.team) {
        setVerifyResult({
          ok: false,
          message: data.error?.message || `키 확인에 실패했습니다 (${resp.status})`,
        });
      } else {
        setVerifyResult({ ok: true, team: data.team, service: data.service || "" });
      }
    } catch {
      setVerifyResult({ ok: false, message: "Prism 게이트웨이에 연결할 수 없습니다." });
    } finally {
      setVerifying(false);
    }
  };

  const handleCopy = async (kind: "setup" | "reset", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      window.setTimeout(() => setCopied((cur) => (cur === kind ? null : cur)), 2000);
    } catch {
      // 클립보드 접근 불가 시 코드 블록에서 직접 복사 가능
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-panel modal-panel-wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="coding-tool-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div>
            <h2 id="coding-tool-modal-title" className="modal-title-with-icon">
              <Terminal size={18} />
              <span>개발 도구 연결 (Claude Code · Codex)</span>
            </h2>
            <p>
              터미널에서 쓰는 코딩 에이전트를 Prism 게이트웨이에 연결해 비용과 보안을 함께 관리합니다.
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="닫기">
            <X size={18} />
          </button>
        </div>

        <div className="modal-form">
          <div className="tool-tab-row">
            <div className="tool-segmented" role="tablist" aria-label="도구 선택">
              <button
                type="button"
                role="tab"
                aria-selected={tool === "claude"}
                className={tool === "claude" ? "active" : ""}
                onClick={() => {
                  setTool("claude");
                  setSelectedAlias("");
                }}
              >
                Claude Code
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tool === "codex"}
                className={tool === "codex" ? "active" : ""}
                onClick={() => {
                  setTool("codex");
                  setSelectedAlias("");
                }}
              >
                Codex CLI
              </button>
            </div>
            <div className="tool-segmented" role="tablist" aria-label="운영체제 선택">
              <button
                type="button"
                role="tab"
                aria-selected={os === "windows"}
                className={os === "windows" ? "active" : ""}
                onClick={() => setOs("windows")}
              >
                Windows
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={os === "unix"}
                className={os === "unix" ? "active" : ""}
                onClick={() => setOs("unix")}
              >
                macOS · Linux
              </button>
            </div>
          </div>

          <div className="form-field">
            <label htmlFor="prism-tool-key">개인 Prism 키</label>
            <div className="tool-key-row">
              <input
                id="prism-tool-key"
                type="password"
                placeholder="prism-..."
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  setVerifyResult(null);
                }}
              />
              <button
                type="button"
                className="secondary-btn"
                disabled={verifying}
                onClick={() => void handleVerifyKey()}
              >
                {verifying ? <Loader2 size={14} className="spin" /> : "키 확인"}
              </button>
            </div>
            {verifyResult && (
              <div className={`tool-verify-banner ${verifyResult.ok ? "ok" : "err"}`}>
                {verifyResult.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                <span>
                  {verifyResult.ok
                    ? `확인 완료 — ${verifyResult.team} · ${verifyResult.service}`
                    : verifyResult.message}
                </span>
              </div>
            )}
          </div>

          <div className="tool-config-grid">
            <div className="form-field">
              <label htmlFor="prism-tool-gateway">Prism Gateway 주소</label>
              <input
                id="prism-tool-gateway"
                type="text"
                value={gatewayUrl}
                onChange={(e) => setGatewayUrl(e.target.value)}
              />
            </div>
            <div className="form-field">
              <label htmlFor="prism-tool-alias">사용할 모델 별칭</label>
              {usableAliases.length > 0 ? (
                <select
                  id="prism-tool-alias"
                  value={effectiveAlias}
                  onChange={(e) => setSelectedAlias(e.target.value)}
                >
                  {usableAliases.map((a) => (
                    <option key={a} value={a}>
                      {a}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="prism-tool-alias"
                  type="text"
                  value={effectiveAlias}
                  onChange={(e) => setSelectedAlias(e.target.value)}
                />
              )}
            </div>
          </div>

          <div className="form-field">
            <div className="tool-cmd-head">
              <label>1줄 자동 연결 명령어</label>
              <button
                type="button"
                className="secondary-btn tool-copy-btn"
                onClick={() => void handleCopy("setup", setupCmd)}
              >
                {copied === "setup" ? <Check size={13} /> : <Copy size={13} />}
                <span>{copied === "setup" ? "복사됨" : "명령어 복사"}</span>
              </button>
            </div>
            <pre className="tool-cmd-box">{setupCmd}</pre>
            <p className="tool-hint">
              {tool === "claude"
                ? "터미널에 붙여넣고 실행한 뒤 claude를 실행하면 모든 요청이 Prism을 거칩니다. API 키·주민번호 포함 요청은 자동 차단됩니다."
                : "터미널에 붙여넣고 실행한 뒤 codex를 실행하세요. 기존 ChatGPT 로그인 상태라면 codex logout을 먼저 실행해야 합니다."}
            </p>
          </div>

          <details className="tool-reset-details">
            <summary>연결 해제(원복) 명령어 보기</summary>
            <div className="tool-cmd-head">
              <span className="tool-hint">기존 설정으로 되돌립니다.</span>
              <button
                type="button"
                className="secondary-btn tool-copy-btn"
                onClick={() => void handleCopy("reset", resetCmd)}
              >
                {copied === "reset" ? <Check size={13} /> : <Copy size={13} />}
                <span>{copied === "reset" ? "복사됨" : "복사"}</span>
              </button>
            </div>
            <pre className="tool-cmd-box">{resetCmd}</pre>
          </details>
        </div>
      </div>
    </div>
  );
}
