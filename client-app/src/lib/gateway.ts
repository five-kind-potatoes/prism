import type {
  ChatMessage,
  ClientAliasesResult,
  ClientRuntimeConfig,
  KeyIdentity,
  PrismErrorInfo,
  PrismReference,
  TokenUsage,
} from "../types";

export interface OutgoingMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatStreamParams {
  alias: string;
  /** 사내 챗봇에서 보낸 질문이면 그 챗봇의 id. 서버가 이 값으로 팀 키를 고른다 */
  chatbotId?: string;
  employeeId?: string;
  messages: OutgoingMessage[];
  references: PrismReference[];
}

export interface ChatStreamCallbacks {
  onMeta: (patch: {
    requestId?: string;
    ignoredParams?: string[];
  }) => void;
  onModel: (model: string) => void;
  onText: (delta: string) => void;
  onUsage: (usage: TokenUsage) => void;
  onRestart: (newModel?: string) => void;
}

export class GatewayError extends Error {
  readonly info: PrismErrorInfo;

  constructor(info: PrismErrorInfo) {
    super(info.message);
    this.name = "GatewayError";
    this.info = info;
  }
}

export function isDesktopRuntime(): boolean {
  return Boolean(typeof window !== "undefined" && window.prismDesktop?.isDesktop);
}

/**
 * 개인정보 차단된 턴이나 오류 턴은 다음 요청의 messages 배열에서 자동 제외한다.
 * (docs/steps/03-보안.md: 주민번호가 지난 대화에 남아 있으면 다음 질문도 계속 차단됨)
 */
export function buildRequestMessages(messages: ChatMessage[]): OutgoingMessage[] {
  return messages
    .filter((msg) => {
      if (msg.excludedFromHistory) return false;
      if (msg.role === "assistant" && (msg.status === "error" || !msg.content.trim())) {
        return false;
      }
      return msg.content.trim().length > 0;
    })
    .map((msg) => ({
      role: msg.role,
      content: msg.content,
    }));
}

export function mapGatewayError(
  status: number,
  code: string | undefined,
  rawMessage: string | undefined,
  retryAfterHeader?: string | null,
): PrismErrorInfo {
  const safeCode = code || `http_${status}`;
  const message = rawMessage?.trim() || `요청을 처리하지 못했습니다 (HTTP ${status})`;
  const parsedRetry = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : NaN;
  const retryAfterSec = Number.isFinite(parsedRetry) && parsedRetry > 0 ? parsedRetry : undefined;

  switch (safeCode) {
    case "personal_info_blocked":
      return {
        status,
        code: safeCode,
        message,
        title: "민감 개인정보가 감지되어 전송이 차단되었습니다",
        guidance:
          "외부 LLM으로 전송되지 않았으며, 이후 대화가 계속 막히지 않도록 이 메시지는 대화 기록에서 자동으로 제외되었습니다. 해당 번호를 빼고 다시 질문해 주세요.",
        excludeFromHistory: true,
      };
    case "budget_exceeded":
      return {
        status,
        code: safeCode,
        message,
        title: "이번 달 팀 예산 한도를 모두 사용했습니다",
        guidance: "팀 예산이 소진되어 새 요청이 차단되었습니다. 콘솔 관리자에게 예산 증액 또는 정책 변경을 요청하세요.",
      };
    case "rate_limited":
      return {
        status,
        code: safeCode,
        message,
        retryAfterSec: retryAfterSec ?? 10,
        title: "분당 호출 한도를 초과했습니다",
        guidance: "잠시 기다린 뒤 다시 시도해 주세요.",
      };
    case "model_not_allowed":
      return {
        status,
        code: safeCode,
        message,
        title: "현재 키로 사용할 수 없는 모델입니다",
        guidance: "하단 모델 선택기에서 제공되는 별칭으로 변경하거나 관리자에게 모델 권한을 요청하세요.",
      };
    case "invalid_api_key":
      return {
        status,
        code: safeCode,
        message,
        title: "사내 AI 인증이 만료되었거나 유효하지 않습니다",
        guidance: "관리자에게 Prism 키 상태를 확인해 달라고 요청하세요.",
      };
    case "model_not_found":
      return {
        status,
        code: safeCode,
        message,
        title: "등록되지 않은 모델 별칭입니다",
        guidance: "하단 모델 선택기에서 제공되는 별칭을 선택하거나 관리자에게 모델 등록을 요청해 주세요.",
      };
    case "cost_not_predictable":
      return {
        status,
        code: safeCode,
        message,
        title: "최대 비용을 계산할 수 없는 요청입니다",
        guidance: "예산 차단 정책을 사용하는 팀에서는 비용 예측이 불가능한 항목을 보낼 수 없습니다.",
      };
    case "request_exceeds_rate_limit":
      return {
        status,
        code: safeCode,
        message,
        title: "요청 크기가 분당 토큰 한도를 넘습니다",
        guidance: "질문 길이를 줄이거나 새 대화를 시작해 주세요.",
      };
    case "privacy_check_unavailable":
      return {
        status,
        code: safeCode,
        message,
        title: "보안 검사 장애로 요청을 중단했습니다",
        guidance: "개인정보 보호를 위해 검사가 정상화될 때까지 외부 전송이 중단됩니다. 잠시 후 다시 시도해 주세요.",
      };
    case "limit_check_unavailable":
      return {
        status,
        code: safeCode,
        message,
        title: "한도 확인 서비스가 일시적으로 응답하지 않습니다",
        guidance: "Redis 장애가 길어져 임시 한도가 종료되었습니다. 잠시 후 다시 시도해 주세요.",
      };
    case "provider_not_configured":
      return {
        status,
        code: safeCode,
        message,
        title: "공급사 API 키가 아직 등록되지 않았습니다",
        guidance: "관리자 콘솔(/docs)에서 공급사 키를 등록하거나, 비용 없는 'prism-fake' 별칭으로 먼저 테스트해 보세요.",
      };
    case "no_provider_available":
    case "provider_error":
    case "provider_timeout":
    case "provider_unreachable":
      return {
        status,
        code: safeCode,
        message,
        title: "LLM 공급사 응답에 실패했습니다",
        guidance: "원래 모델과 대체 모델 모두 응답하지 못했습니다. 잠시 후 다시 시도해 주세요.",
      };
    case "stream_interrupted":
      return {
        status,
        code: safeCode,
        message,
        title: "답변 수신 도중 연결이 끊겼습니다",
        guidance: "연결 설정에서 '스트리밍 재시작(prism.restart)'이 켜져 있고 대체 모델이 있으면 자동으로 복구됩니다.",
      };
    default:
      return {
        status,
        code: safeCode,
        message,
        title: status === 401 ? "인증이 필요합니다" : "요청 처리 중 오류가 발생했습니다",
        guidance: "잠시 후 다시 시도하거나 Prism 인스펙터에서 Request ID를 확인해 주세요.",
      };
  }
}

export interface ParsedSseEvent {
  done?: boolean;
  model?: string;
  text?: string;
  usage?: TokenUsage;
  restart?: boolean;
  error?: { code?: string; message?: string; type?: string };
}

export function parseSseDataPayload(raw: string): ParsedSseEvent {
  const trimmed = raw.trim();
  if (trimmed === "[DONE]") {
    return { done: true };
  }
  const parsed = JSON.parse(trimmed) as {
    model?: string;
    choices?: Array<{
      delta?: { content?: string | null; refusal?: string | null };
    }>;
    usage?: TokenUsage | null;
    prism?: { event?: string };
    error?: { code?: string; message?: string; type?: string };
  };

  if (parsed.error) {
    return { error: parsed.error };
  }

  const delta = parsed.choices?.[0]?.delta;
  const text =
    typeof delta?.content === "string" && delta.content.length > 0
      ? delta.content
      : typeof delta?.refusal === "string" && delta.refusal.length > 0
        ? delta.refusal
        : undefined;

  return {
    model: parsed.model,
    text,
    usage: parsed.usage ?? undefined,
    restart: parsed.prism?.event === "restart",
  };
}

/**
 * 증분 SSE 버퍼 파서. 여러 청크로 쪼개진 `data:` 라인을 안전하게 조립한다.
 */
export class SseParser {
  private pending = "";
  private dataLines: string[] = [];

  feed(chunk: string): string[] {
    this.pending += chunk;
    const payloads: string[] = [];
    let idx: number;
    while ((idx = this.pending.indexOf("\n")) !== -1) {
      const line = this.pending.slice(0, idx).replace(/\r$/, "");
      this.pending = this.pending.slice(idx + 1);
      if (line === "") {
        if (this.dataLines.length > 0) {
          payloads.push(this.dataLines.join("\n"));
          this.dataLines = [];
        }
      } else if (line.startsWith("data:")) {
        this.dataLines.push(line.slice(5).replace(/^ /, ""));
      }
    }
    return payloads;
  }

  flush(): string[] {
    const out: string[] = [];
    if (this.pending.startsWith("data:")) {
      this.dataLines.push(this.pending.slice(5).replace(/^ /, ""));
    }
    this.pending = "";
    if (this.dataLines.length > 0) {
      out.push(this.dataLines.join("\n"));
      this.dataLines = [];
    }
    return out;
  }
}

function buildChatBody(params: ChatStreamParams): string {
  const prism: Record<string, unknown> = {
    restart: true,
  };
  if (params.employeeId?.trim()) prism.user = params.employeeId.trim();
  if (params.references.length > 0) {
    prism.references = params.references.map((r) => ({
      id: r.id,
      version: r.version,
      text: r.text,
    }));
  }

  return JSON.stringify({
    model: params.alias,
    messages: params.messages,
    stream: true,
    stream_options: { include_usage: true },
    prism,
  });
}

function parseErrorJson(bodyText: string): { code?: string; message?: string } {
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { code?: string; message?: string };
      detail?: string;
    };
    return {
      code: parsed.error?.code,
      message: parsed.error?.message || parsed.detail,
    };
  } catch {
    return { message: bodyText.slice(0, 300) };
  }
}

export function pickAvailableAlias(
  aliases: string[],
  preferred: Array<string | undefined>,
): string {
  if (aliases.length === 0) return "";
  for (const candidate of preferred) {
    if (candidate && aliases.includes(candidate)) {
      return candidate;
    }
  }
  return aliases[0];
}

export async function loadClientConfig(): Promise<ClientRuntimeConfig> {
  try {
    if (isDesktopRuntime() && window.prismDesktop) {
      return await window.prismDesktop.getClientConfig();
    }
    const res = await fetch("/api/client/config");
    if (!res.ok) return { modelAlias: "" };
    const data = (await res.json()) as Partial<ClientRuntimeConfig>;
    return { modelAlias: data.modelAlias || "" };
  } catch {
    return { modelAlias: "" };
  }
}

export async function loadClientAliases(): Promise<ClientAliasesResult> {
  try {
    if (isDesktopRuntime() && window.prismDesktop) {
      const data = await window.prismDesktop.getClientAliases();
      const aliases = Array.isArray(data?.aliases) ? data.aliases.filter(Boolean) : [];
      const status =
        data?.status === "ok" || data?.status === "empty" || data?.status === "unreachable"
          ? data.status
          : aliases.length > 0
            ? "ok"
            : "empty";
      return { aliases, status };
    }
    const res = await fetch("/api/client/aliases");
    if (!res.ok) return { aliases: [], status: "unreachable" };
    const data = (await res.json()) as Partial<ClientAliasesResult>;
    const aliases = Array.isArray(data.aliases) ? data.aliases.filter(Boolean) : [];
    const status =
      data.status === "ok" || data.status === "empty" || data.status === "unreachable"
        ? data.status
        : aliases.length > 0
          ? "ok"
          : "empty";
    return { aliases, status };
  } catch {
    return { aliases: [], status: "unreachable" };
  }
}

export async function verifyKey(): Promise<KeyIdentity | null> {
  const url = "/v1/key";
  try {
    let ok: boolean;
    let body: string;

    if (isDesktopRuntime() && window.prismDesktop) {
      const res = await window.prismDesktop.requestJson({ url, method: "GET" });
      ok = res.ok;
      body = res.body;
    } else {
      const res = await fetch(url, { method: "GET" });
      ok = res.ok;
      body = await res.text();
    }

    if (!ok) return null;
    return JSON.parse(body) as KeyIdentity;
  } catch {
    return null;
  }
}

export async function streamChatCompletion(
  params: ChatStreamParams,
  callbacks: ChatStreamCallbacks,
  signal: AbortSignal,
): Promise<void> {
  const url = "/v1/chat/completions";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (params.chatbotId) headers["X-Chatbot-Id"] = params.chatbotId;
  const body = buildChatBody(params);

  if (isDesktopRuntime() && window.prismDesktop) {
    await streamViaDesktop(url, headers, body, callbacks, signal);
    return;
  }

  const response = await fetch(url, {
    method: "POST",
    headers,
    body,
    signal,
  });

  const requestId = response.headers.get("X-Request-ID") || undefined;
  const ignoredRaw = response.headers.get("X-Prism-Ignored-Params");
  const ignoredParams = ignoredRaw
    ? ignoredRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  callbacks.onMeta({ requestId, ignoredParams });

  if (!response.ok) {
    const text = await response.text();
    const err = parseErrorJson(text);
    throw new GatewayError(
      mapGatewayError(response.status, err.code, err.message, response.headers.get("Retry-After")),
    );
  }

  const contentType = response.headers.get("Content-Type") || "";
  if (!response.body || !contentType.includes("text/event-stream")) {
    // Non-streaming JSON fallback just in case
    const text = await response.text();
    const parsed = JSON.parse(text) as {
      model?: string;
      choices?: Array<{ message?: { content?: string } }>;
      usage?: TokenUsage;
    };
    if (parsed.model) callbacks.onModel(parsed.model);
    if (parsed.choices?.[0]?.message?.content) callbacks.onText(parsed.choices[0].message.content);
    if (parsed.usage) callbacks.onUsage(parsed.usage);
    return;
  }

  const parser = new SseParser();
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let completed = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const rawPayload of parser.feed(value)) {
        const event = parseSseDataPayload(rawPayload);
        if (event.done) {
          completed = true;
          return;
        }
        if (event.error) {
          throw new GatewayError(
            mapGatewayError(502, event.error.code || "stream_interrupted", event.error.message),
          );
        }
        if (event.restart) {
          callbacks.onRestart(event.model);
          continue;
        }
        if (event.model) callbacks.onModel(event.model);
        if (event.text) callbacks.onText(event.text);
        if (event.usage) callbacks.onUsage(event.usage);
      }
    }
    for (const rawPayload of parser.flush()) {
      const event = parseSseDataPayload(rawPayload);
      if (event.done) {
        completed = true;
        return;
      }
      if (event.error) {
        throw new GatewayError(
          mapGatewayError(502, event.error.code || "stream_interrupted", event.error.message),
        );
      }
      if (event.text) callbacks.onText(event.text);
      if (event.usage) callbacks.onUsage(event.usage);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  if (!completed && !signal.aborted) {
    throw new GatewayError(
      mapGatewayError(502, "stream_interrupted", "답변 스트림이 완료 신호 없이 종료되었습니다."),
    );
  }
}

function streamViaDesktop(
  url: string,
  headers: Record<string, string>,
  body: string,
  callbacks: ChatStreamCallbacks,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const bridge = window.prismDesktop;
    if (!bridge) {
      reject(new Error("Desktop bridge unavailable"));
      return;
    }

    const parser = new SseParser();
    let headerInfo: {
      status: number;
      ok: boolean;
      retryAfter?: string;
    } | null = null;
    let errorBuffer = "";
    let finished = false;
    let sawDone = false;

    const finish = (err?: Error) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };

    const cancel = bridge.startChatStream(
      { url, headers, body },
      {
        onHeaders(info) {
          headerInfo = { status: info.status, ok: info.ok, retryAfter: info.retryAfter };
          const ignoredParams = info.ignoredParams
            ? info.ignoredParams
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined;
          callbacks.onMeta({ requestId: info.requestId, ignoredParams });
        },
        onChunk(chunk) {
          if (finished) return;
          if (headerInfo && !headerInfo.ok) {
            errorBuffer += chunk;
            return;
          }
          try {
            for (const rawPayload of parser.feed(chunk)) {
              const event = parseSseDataPayload(rawPayload);
              if (event.done) {
                sawDone = true;
                cancel();
                finish();
                return;
              }
              if (event.error) {
                cancel();
                finish(
                  new GatewayError(
                    mapGatewayError(502, event.error.code || "stream_interrupted", event.error.message),
                  ),
                );
                return;
              }
              if (event.restart) {
                callbacks.onRestart(event.model);
                continue;
              }
              if (event.model) callbacks.onModel(event.model);
              if (event.text) callbacks.onText(event.text);
              if (event.usage) callbacks.onUsage(event.usage);
            }
          } catch (err) {
            cancel();
            finish(err instanceof Error ? err : new Error(String(err)));
          }
        },
        onEnd() {
          if (finished) return;
          if (headerInfo && !headerInfo.ok) {
            const err = parseErrorJson(errorBuffer);
            finish(
              new GatewayError(
                mapGatewayError(headerInfo.status, err.code, err.message, headerInfo.retryAfter),
              ),
            );
            return;
          }
          if (!sawDone) {
            finish(
              new GatewayError(
                mapGatewayError(502, "stream_interrupted", "답변 스트림이 완료 신호 없이 종료되었습니다."),
              ),
            );
            return;
          }
          finish();
        },
        onError(message) {
          finish(new GatewayError(mapGatewayError(503, "provider_unreachable", message)));
        },
      },
    );

    const onAbort = () => {
      cancel();
      finish(new DOMException("Aborted", "AbortError"));
    };

    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}
