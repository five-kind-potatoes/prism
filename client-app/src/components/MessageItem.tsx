import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  KeyRound,
  Lock,
  RotateCcw,
  ShieldAlert,
  Wallet,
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
  /** 막힌 정보를 꼭 써야 할 때 여는 신청 창 */
  onRequestException: () => void;
}

function ErrorCard({
  error,
  canRetry,
  onRetry,
  onRequestException,
}: {
  error: PrismErrorInfo;
  canRetry: boolean;
  onRetry: () => void;
  onRequestException: () => void;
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
          {error.code === "personal_info_blocked" && (
            <button type="button" className="guardrail-btn" onClick={onRequestException}>
              보안 예외 신청
            </button>
          )}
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
  onRequestException,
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
        </div>

        {meta?.error ? (
          <ErrorCard error={meta.error} canRetry={canRetry} onRetry={onRetry} onRequestException={onRequestException} />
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
