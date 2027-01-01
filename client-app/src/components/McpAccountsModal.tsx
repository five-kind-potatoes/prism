import { Check, ExternalLink, KeyRound, Link2, RefreshCw, Unlink, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

interface MyMcpServer {
  id: number;
  name: string;
  display_name: string;
  description: string;
  url: string;
  credential_scope: "per_user_oauth" | "per_user_token";
  connected: boolean;
  connected_as: string | null;
  expires_at: string | null;
  updated_at: string | null;
}

export function McpAccountsModal({
  open,
  onClose,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [servers, setServers] = useState<MyMcpServer[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tokenInputs, setTokenInputs] = useState<Record<number, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const resp = await fetch("/api/client/mcp/servers", { credentials: "same-origin" });
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        setError(data?.detail || "개인 MCP 서버 목록을 불러오지 못했습니다.");
        setServers([]);
        return;
      }
      setServers(Array.isArray(data) ? data : []);
    } catch {
      setError("서버에 연결할 수 없습니다.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      setNotice(null);
      void load();
    }
  }, [open, load]);

  // OAuth 팝업 완료 메시지 수신
  useEffect(() => {
    if (!open) return;
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      const d = ev.data;
      if (!d || d.type !== "prism-mcp-oauth") return;
      setBusyId(null);
      if (d.ok) {
        setError(null);
        setNotice(d.message || "외부 MCP 계정이 연결되었습니다.");
        void load();
        onChanged();
      } else {
        setError(d.message || "OAuth 연결에 실패했습니다.");
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [open, load, onChanged]);

  if (!open) return null;

  async function startOAuth(srv: MyMcpServer) {
    setBusyId(srv.id);
    setError(null);
    setNotice(null);
    try {
      const resp = await fetch(`/api/client/mcp/servers/${srv.id}/oauth/start`, {
        method: "POST",
        credentials: "same-origin",
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.authorize_url) {
        setError(data?.detail || "OAuth 로그인을 시작할 수 없습니다.");
        setBusyId(null);
        return;
      }
      const popup = window.open(data.authorize_url, "prism-mcp-oauth", "width=560,height=720");
      if (!popup) {
        setError("브라우저 팝업이 차단되었습니다. 팝업 허용 후 다시 시도해 주세요.");
        setBusyId(null);
      }
    } catch {
      setError("OAuth 연결 요청 중 오류가 발생했습니다.");
      setBusyId(null);
    }
  }

  async function saveToken(srv: MyMcpServer) {
    const raw = (tokenInputs[srv.id] || "").trim();
    if (!raw) return;
    setBusyId(srv.id);
    setError(null);
    setNotice(null);
    try {
      const resp = await fetch(`/api/client/mcp/servers/${srv.id}/token`, {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: raw }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        setError(data?.detail || "개인 토큰 저장에 실패했습니다.");
        return;
      }
      setTokenInputs((prev) => ({ ...prev, [srv.id]: "" }));
      setNotice(`'${srv.display_name}' 개인 토큰이 암호화되어 저장되었습니다.`);
      await load();
      onChanged();
    } finally {
      setBusyId(null);
    }
  }

  async function disconnect(srv: MyMcpServer) {
    setBusyId(srv.id);
    setError(null);
    setNotice(null);
    try {
      const resp = await fetch(`/api/client/mcp/servers/${srv.id}/credentials`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      if (!resp.ok) {
        setError("연결 해제에 실패했습니다.");
        return;
      }
      setNotice(`'${srv.display_name}' 연결을 해제했습니다.`);
      await load();
      onChanged();
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 70,
        background: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        padding: 16,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          width: "min(640px, 100%)",
          maxHeight: "85vh",
          background: "var(--surface, #fff)",
          color: "var(--text, #111827)",
          borderRadius: 14,
          border: "1px solid var(--border, #e5e7eb)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 20px 50px rgba(0,0,0,0.22)",
        }}
      >
        <div
          style={{
            padding: "14px 18px",
            borderBottom: "1px solid var(--border, #e5e7eb)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Link2 size={17} />
            <strong>내 MCP 계정 연결</strong>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" className="icon-btn" onClick={() => void load()} title="새로고침">
              <RefreshCw size={15} />
            </button>
            <button type="button" className="icon-btn" onClick={onClose} aria-label="닫기">
              <X size={18} />
            </button>
          </div>
        </div>

        <div style={{ padding: 18, overflowY: "auto", display: "flex", flexDirection: "column", gap: 12 }}>
          <p style={{ margin: 0, fontSize: 12.5, opacity: 0.78, lineHeight: 1.5 }}>
            여기에 연결한 계정은 현재 로그인한 <b>본인의 권한으로만</b> 사용되며, 토큰은 Prism 서버에 AES-256으로 암호화되어 보관됩니다. 다른 직원과 공유되지 않습니다.
          </p>

          {error && (
            <div style={{ padding: "8px 12px", borderRadius: 8, background: "rgba(239, 68, 68, 0.12)", color: "#dc2626", fontSize: 12.5 }}>
              {error}
            </div>
          )}
          {notice && (
            <div style={{ padding: "8px 12px", borderRadius: 8, background: "rgba(22, 163, 74, 0.12)", color: "#15803d", fontSize: 12.5 }}>
              {notice}
            </div>
          )}

          {loading && <p style={{ fontSize: 13, opacity: 0.7 }}>목록을 불러오는 중...</p>}

          {!loading && servers.length === 0 && (
            <div
              style={{
                padding: 20,
                borderRadius: 10,
                border: "1px dashed var(--border, #d1d5db)",
                fontSize: 13,
                opacity: 0.8,
                textAlign: "center",
              }}
            >
              개인 계정으로 연결할 MCP 서버가 아직 없습니다.
              <br />
              관리자 콘솔 &gt; MCP 게이트웨이에서 서버 인증 범위를 <b>직원별 OAuth 2.1</b> 또는 <b>직원별 개인 토큰</b>으로 설정하면 여기에 나타납니다.
            </div>
          )}

          {servers.map((srv) => (
            <div
              key={srv.id}
              style={{
                padding: 14,
                borderRadius: 10,
                border: "1px solid var(--border, #e5e7eb)",
                display: "flex",
                flexDirection: "column",
                gap: 10,
              }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <strong style={{ fontSize: 14 }}>{srv.display_name}</strong>
                    <code style={{ fontSize: 11, opacity: 0.7 }}>{srv.name}</code>
                    {srv.connected && (
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                          padding: "1px 7px",
                          borderRadius: 999,
                          fontSize: 11,
                          fontWeight: 600,
                          background: "rgba(22, 163, 74, 0.14)",
                          color: "#15803d",
                        }}
                      >
                        <Check size={11} /> {srv.connected_as || "연결됨"}
                      </span>
                    )}
                  </div>
                  {srv.description && (
                    <p style={{ margin: "4px 0 0", fontSize: 12, opacity: 0.75 }}>{srv.description}</p>
                  )}
                </div>

                <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                  {srv.credential_scope === "per_user_oauth" && (
                    <button
                      type="button"
                      disabled={busyId === srv.id}
                      onClick={() => void startOAuth(srv)}
                      style={{
                        padding: "6px 12px",
                        borderRadius: 8,
                        border: "none",
                        background: "#2563eb",
                        color: "#fff",
                        fontSize: 12,
                        fontWeight: 600,
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        cursor: "pointer",
                      }}
                    >
                      <ExternalLink size={13} />
                      {srv.connected ? "다시 연결" : "OAuth 연결"}
                    </button>
                  )}
                  {srv.connected && (
                    <button
                      type="button"
                      disabled={busyId === srv.id}
                      onClick={() => void disconnect(srv)}
                      style={{
                        padding: "6px 10px",
                        borderRadius: 8,
                        border: "1px solid var(--border, #d1d5db)",
                        background: "transparent",
                        color: "inherit",
                        fontSize: 12,
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        cursor: "pointer",
                      }}
                    >
                      <Unlink size={13} /> 해제
                    </button>
                  )}
                </div>
              </div>

              {srv.credential_scope === "per_user_token" && (
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    type="password"
                    value={tokenInputs[srv.id] || ""}
                    onChange={(e) => setTokenInputs((prev) => ({ ...prev, [srv.id]: e.target.value }))}
                    placeholder={srv.connected ? "새 개인 토큰으로 교체할 때만 입력" : "본인 개인 토큰(PAT) 입력"}
                    style={{
                      flex: 1,
                      padding: "7px 10px",
                      borderRadius: 8,
                      border: "1px solid var(--border, #d1d5db)",
                      background: "transparent",
                      color: "inherit",
                      fontSize: 12.5,
                    }}
                  />
                  <button
                    type="button"
                    disabled={busyId === srv.id || !(tokenInputs[srv.id] || "").trim()}
                    onClick={() => void saveToken(srv)}
                    style={{
                      padding: "6px 12px",
                      borderRadius: 8,
                      border: "none",
                      background: "#2563eb",
                      color: "#fff",
                      fontSize: 12,
                      fontWeight: 600,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      cursor: "pointer",
                    }}
                  >
                    <KeyRound size={13} /> 저장
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
