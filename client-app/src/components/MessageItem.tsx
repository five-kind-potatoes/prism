import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  KeyRound,
  Loader2,
  Lock,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Wallet,
  Wrench,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { ChatMessage, PrismErrorInfo } from "../types";
import { MarkdownContent } from "./MarkdownContent";
import { APP_NAME } from "../lib/brand";
import { CompanyLogo } from "./CompanyLogo";

interface MessageItemProps {
  message: ChatMessage;
  canRetry: boolean;
  onRetry: () => void;
}

function ErrorCard({
  error,
  canRetry,
  onRetry,
}: {
  error: PrismErrorInfo;
  canRetry: boolean;
  onRetry: () => void;
}) {
  const [countdown, setCountdown] = useState(error.retryAfterSec ?? 0);

  useEffect(() => {
    setCountdown(error.retryAfterSec ?? 0);
  }, [error.retryAfterSec]);

  useEffect(() => {
    if (countdown <= 0) return;
    const timer = window.setInterval(() => {
      setCountdown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [countdown]);

  let icon = <AlertTriangle size={18} />;
  let tone = "danger";

  if (error.code === "personal_info_blocked") {
    icon = <ShieldAlert size={18} />;
    tone = "danger";
  } else if (["budget_exceeded", "service_limit_exceeded", "employee_limit_exceeded", "org_budget_exceeded"].includes(error.code)) {
    icon = <Wallet size={18} />;
    tone = "warning";
  } else if (error.code === "rate_limited") {
    icon = <Clock size={18} />;
    tone = "warning";
  } else if (error.code === "model_not_allowed") {
    icon = <Lock size={18} />;
    tone = "warning";
  } else if (error.code === "invalid_api_key") {
    icon = <KeyRound size={18} />;
    tone = "warning";
  }

  return (
    <div className={`guardrail-card ${tone}`} role="alert">
      <div className="guardrail-icon">{icon}</div>
      <div className="guardrail-body">
        <div className="guardrail-header">
          <strong>{error.title}</strong>
        </div>
        <p className="guardrail-msg">{error.message}</p>
        {error.guidance && <p className="guardrail-guidance">{error.guidance}</p>}

        <div className="guardrail-actions">
          {canRetry &&
            error.code !== "personal_info_blocked" &&
            error.code !== "invalid_api_key" && (
              <button
                type="button"
                className="guardrail-btn"
                disabled={countdown > 0}
                onClick={onRetry}
              >
                <RotateCcw size={13} />
                <span>{countdown > 0 ? `${countdown}초 후 다시 시도` : "다시 시도"}</span>
              </button>
            )}
        </div>
      </div>
    </div>
  );
}

export function MessageItem({
  message,
  canRetry,
  onRetry,
}: MessageItemProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard?.writeText(message.content).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  if (message.role === "user") {
    return (
      <article className="msg-row user">
        <div className="user-bubble-wrap">
          {message.attachedFiles && message.attachedFiles.length > 0 && (
            <div className="user-attached-list">
              {message.attachedFiles.map((f) => (
                <span key={f.id} className="user-attached-pill">
                  {f.id}
                  {f.lines ? ` · ${f.lines}L` : ""}
                </span>
              ))}
            </div>
          )}
          <div className={`user-bubble ${message.excludedFromHistory ? "excluded" : ""}`}>
            {message.content}
          </div>
          {message.maskedNote && <span className="masked-note">{message.maskedNote}</span>}
        </div>
      </article>
    );
  }

  const meta = message.meta;

  return (
    <article className="msg-row assistant">
      <div className="assistant-avatar" aria-hidden="true">
        <CompanyLogo size={16} />
      </div>

      <div className="assistant-column">
        <div className="assistant-meta-line">
          <strong>{APP_NAME}</strong>
          {message.status === "stopped" && <span className="stopped-tag">생성 중단됨</span>}
          {message.status === "streaming" && meta?.agentStatus && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 11.5,
                opacity: 0.72,
              }}
            >
              <Loader2 size={11} className="spin" />
              <span>{meta.agentStatus}</span>
            </span>
          )}
        </div>

        {meta?.mcpSteps && meta.mcpSteps.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 10 }}>
            {meta.mcpSteps.map((step) => {
              const blocked = step.status === "blocked_permission" || step.status === "blocked_guardrail" || step.isError;
              const maskText = step.masked
                ? Object.entries(step.masked)
                    .map(([k, v]) => `${k} ${v}건 마스킹`)
                    .join(", ")
                : "";
              const timingText = step.cached
                ? "캐시"
                : typeof step.latencyMs === "number"
                  ? step.latencyMs >= 1000
                    ? `${(step.latencyMs / 1000).toFixed(1)}s`
                    : `${step.latencyMs}ms`
                  : "";
              const hasArgs = step.arguments && Object.keys(step.arguments).length > 0;
              return (
                <details
                  key={step.callId}
                  style={{
                    border: `1px solid ${blocked ? "#ef4444" : "var(--border, #e5e7eb)"}`,
                    borderRadius: 8,
                    padding: "6px 10px",
                    fontSize: 12,
                    background: blocked ? "rgba(239, 68, 68, 0.06)" : "rgba(37, 99, 235, 0.04)",
                  }}
                >
                  <summary
                    style={{
                      cursor: "pointer",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      listStyle: "none",
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                      {step.status === "running" ? (
                        <Loader2 size={13} className="spin" />
                      ) : blocked ? (
                        <ShieldAlert size={13} color="#dc2626" />
                      ) : (
                        <ShieldCheck size={13} color="#16a34a" />
                      )}
                      <Wrench size={12} />
                      <code>{step.name}</code>
                    </span>
                    <span style={{ display: "inline-flex", gap: 8, fontSize: 11, opacity: 0.85 }}>
                      {maskText && <span style={{ color: "#d97706" }}>🔒 {maskText}</span>}
                      {timingText && <span style={{ opacity: 0.7 }}>{timingText}</span>}
                      <span>
                        {step.status === "running"
                          ? "실행 중..."
                          : step.status === "blocked_permission"
                            ? "권한 차단"
                            : step.status === "blocked_guardrail"
                              ? "민감정보 차단"
                              : step.status === "ok"
                                ? "완료"
                                : step.status}
                      </span>
                    </span>
                  </summary>
                  {hasArgs && (
                    <pre
                      style={{
                        margin: "6px 0 0",
                        padding: "5px 8px",
                        borderRadius: 6,
                        background: "rgba(15, 23, 42, 0.05)",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                        fontSize: 11,
                        maxHeight: 120,
                        overflowY: "auto",
                        opacity: 0.82,
                      }}
                    >
                      {`인자: ${JSON.stringify(step.arguments)}`}
                    </pre>
                  )}
                  {step.preview && (
                    <pre
                      style={{
                        margin: "6px 0 0",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                        fontSize: 11,
                        maxHeight: 200,
                        overflowY: "auto",
                        opacity: 0.85,
                      }}
                    >
                      {step.preview}
                    </pre>
                  )}
                </details>
              );
            })}
          </div>
        )}

        {meta?.error ? (
          <ErrorCard error={meta.error} canRetry={canRetry} onRetry={onRetry} />
        ) : (
          <div className="assistant-content">
            {message.content ? (
              <MarkdownContent content={message.content} />
            ) : (
              message.status === "streaming" && (
                <div className="thinking-dots" aria-label="답변 생성 중">
                  <span />
                  <span />
                  <span />
                </div>
              )
            )}
            {message.status === "streaming" && message.content && (
              <span className="stream-caret" aria-hidden="true" />
            )}
          </div>
        )}

        {message.status !== "streaming" && (
          <div className="msg-actions">
            {message.content && (
              <button type="button" className="msg-action-btn" onClick={handleCopy}>
                {copied ? <Check size={13} /> : <Copy size={13} />}
                <span>{copied ? "복사됨" : "복사"}</span>
              </button>
            )}
            {canRetry && !meta?.error && (
              <button type="button" className="msg-action-btn" onClick={onRetry}>
                <RotateCcw size={13} />
                <span>다시 생성</span>
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  );
}
