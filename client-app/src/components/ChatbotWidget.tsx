import {
  AlertTriangle,
  ArrowUp,
  Bot,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Laptop,
  Megaphone,
  RotateCcw,
  ShieldCheck,
  Square,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEPARTMENT_CHATBOTS,
  type ChatbotIconKey,
  type DepartmentChatbot,
} from "../lib/chatbots";
import {
  buildRequestMessages,
  GatewayError,
  mapGatewayError,
  type OutgoingMessage,
  streamChatCompletion,
} from "../lib/gateway";
import type { ChatMessage } from "../types";
import { MarkdownContent } from "./MarkdownContent";

function makeBotMsgId(): string {
  return `bot_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function renderBotIcon(icon: ChatbotIconKey, size = 18) {
  switch (icon) {
    case "calendar":
      return <CalendarDays size={size} />;
    case "megaphone":
      return <Megaphone size={size} />;
    case "laptop":
      return <Laptop size={size} />;
    case "shield":
      return <ShieldCheck size={size} />;
  }
}

interface ChatbotListProps {
  messagesByBot: Record<string, ChatMessage[]>;
  onSelectBot: (bot: DepartmentChatbot) => void;
}

/** 부서 챗봇 카드 목록 */
function ChatbotCardList({ messagesByBot, onSelectBot }: ChatbotListProps) {
  return (
    <ul className="chatbot-card-list">
      {DEPARTMENT_CHATBOTS.map((bot) => {
        const msgCount = (messagesByBot[bot.id] ?? []).length;
        return (
          <li key={bot.id}>
            <button
              type="button"
              className="chatbot-card"
              onClick={() => onSelectBot(bot)}
            >
              <span className={`chatbot-avatar accent-${bot.accent}`}>
                {renderBotIcon(bot.icon, 18)}
              </span>
              <div className="chatbot-card-content">
                <div className="chatbot-card-top">
                  <strong>{bot.name}</strong>
                  <span className={`chatbot-team-badge accent-${bot.accent}`}>{bot.team}</span>
                </div>
                <p>{bot.description}</p>
                {msgCount > 0 && (
                  <span className="chatbot-card-active">대화 이어서 하기</span>
                )}
              </div>
              <ChevronRight size={15} className="chatbot-card-chevron" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function ChatbotListContent({ messagesByBot, onSelectBot }: ChatbotListProps) {
  return (
    <div className="chatbot-list-body">
      <p className="chatbot-list-intro">
        부서 챗봇을 선택하면 화면이 반으로 나뉘어 범용 채팅과 나란히 대화할 수 있습니다.
      </p>

      <ChatbotCardList messagesByBot={messagesByBot} onSelectBot={onSelectBot} />
    </div>
  );
}

interface ChatbotLauncherProps {
  open: boolean;
  messagesByBot: Record<string, ChatMessage[]>;
  onToggle: () => void;
  onClose: () => void;
  onSelectBot: (bot: DepartmentChatbot) => void;
}

export function ChatbotLauncher({
  open,
  messagesByBot,
  onToggle,
  onClose,
  onSelectBot,
}: ChatbotLauncherProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  return (
    <div className="chatbot-widget-root">
      {open && (
        <section className="chatbot-picker-popup" aria-label="사내 챗봇 목록">
          <header className="chatbot-phone-header">
            <div className="chatbot-header-title">
              <span className="chatbot-header-logo">
                <Bot size={16} />
              </span>
              <div>
                <strong>사내 챗봇</strong>
                <span>부서별 업무 도우미 선택</span>
              </div>
            </div>
            <button
              type="button"
              className="chatbot-icon-btn"
              onClick={onClose}
              aria-label="챗봇 목록 닫기"
            >
              <X size={16} />
            </button>
          </header>

          <ChatbotListContent messagesByBot={messagesByBot} onSelectBot={onSelectBot} />
        </section>
      )}

      <button
        type="button"
        className={`chatbot-fab ${open ? "open" : ""}`}
        onClick={onToggle}
        aria-label={open ? "사내 챗봇 목록 닫기" : "사내 챗봇 열기"}
        title="사내 챗봇"
      >
        {open ? <X size={20} /> : <Bot size={21} />}
        <span className="chatbot-fab-label">사내 챗봇</span>
      </button>
    </div>
  );
}

interface ChatbotSplitPaneProps {
  selectedBotId: string | null;
  messagesByBot: Record<string, ChatMessage[]>;
  setMessagesByBot: React.Dispatch<React.SetStateAction<Record<string, ChatMessage[]>>>;
  selectedAlias: string;
  aliases: string[];
  employeeId: string;
  onSelectBot: (bot: DepartmentChatbot) => void;
  onShowList: () => void;
  onCloseSplit: () => void;
  onRefreshAliases: () => void;
}

export function ChatbotSplitPane({
  selectedBotId,
  messagesByBot,
  setMessagesByBot,
  selectedAlias,
  aliases,
  employeeId,
  onSelectBot,
  onShowList,
  onCloseSplit,
  onRefreshAliases,
}: ChatbotSplitPaneProps) {
  const [input, setInput] = useState("");
  const [streamingBotId, setStreamingBotId] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const selectedBot = useMemo<DepartmentChatbot | null>(
    () => DEPARTMENT_CHATBOTS.find((b) => b.id === selectedBotId) ?? null,
    [selectedBotId],
  );

  const activeMessages = selectedBot ? messagesByBot[selectedBot.id] ?? [] : [];
  const isStreamingActive = Boolean(selectedBot && streamingBotId === selectedBot.id);
  const hasModels = aliases.length > 0 && Boolean(selectedAlias);

  const scrollToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, []);

  useEffect(() => {
    if (selectedBot) {
      scrollToBottom();
    }
  }, [selectedBot, activeMessages.length, scrollToBottom]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [input]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const stopStreaming = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStreamingBotId(null);
  }, []);

  const handleBackToList = () => {
    if (streamingBotId) stopStreaming();
    setInput("");
    onShowList();
  };

  const handleClose = () => {
    if (streamingBotId) stopStreaming();
    setInput("");
    onCloseSplit();
  };

  const handleResetChat = () => {
    if (!selectedBot) return;
    if (streamingBotId === selectedBot.id) stopStreaming();
    setMessagesByBot((prev) => {
      const next = { ...prev };
      delete next[selectedBot.id];
      return next;
    });
  };

  const sendMessage = useCallback(
    async (overrideText?: string) => {
      if (!selectedBot) return;
      const text = (overrideText ?? input).trim();
      if (!text || streamingBotId) return;

      const botId = selectedBot.id;
      const prevMsgs = messagesByBot[botId] ?? [];
      const userMsg: ChatMessage = {
        id: makeBotMsgId(),
        role: "user",
        content: text,
        createdAt: Date.now(),
        status: "done",
      };

      if (!hasModels) {
        const noModelReply: ChatMessage = {
          id: makeBotMsgId(),
          role: "assistant",
          content:
            "현재 제공되는 모델이 없어 답변을 드릴 수 없습니다.\n관리자가 사용 가능한 모델을 연결하면 바로 이용하실 수 있습니다.",
          createdAt: Date.now(),
          status: "done",
          excludedFromHistory: true,
        };
        setMessagesByBot((prev) => ({
          ...prev,
          [botId]: [...prevMsgs, userMsg, noModelReply],
        }));
        setInput("");
        scrollToBottom();
        onRefreshAliases();
        return;
      }
      const assistantId = makeBotMsgId();
      const assistantPlaceholder: ChatMessage = {
        id: assistantId,
        role: "assistant",
        content: "",
        createdAt: Date.now(),
        status: "streaming",
        meta: {
          requestedAlias: selectedAlias,
          user: employeeId,
          referenceCount: selectedBot.references.length,
          referenceIds: selectedBot.references.map((r) => r.id),
          events: [{ timeMs: 0, label: "요청 전송", kind: "info" }],
        },
      };

      const historyWithUser = [...prevMsgs, userMsg];
      setMessagesByBot((prev) => ({
        ...prev,
        [botId]: [...historyWithUser, assistantPlaceholder],
      }));
      setInput("");
      setStreamingBotId(botId);
      scrollToBottom();

      const controller = new AbortController();
      abortRef.current = controller;

      const patchAssistant = (fn: (m: ChatMessage) => ChatMessage) => {
        setMessagesByBot((prev) => ({
          ...prev,
          [botId]: (prev[botId] ?? []).map((m) => (m.id === assistantId ? fn(m) : m)),
        }));
      };

      const referenceBlock = selectedBot.references
        .map((r) => `[참고 규정: ${r.id} (${r.version})]\n${r.text}`)
        .join("\n\n");

      const systemContent = referenceBlock
        ? `${selectedBot.systemPrompt}\n\n${referenceBlock}`
        : selectedBot.systemPrompt;

      const outgoing: OutgoingMessage[] = [
        { role: "system", content: systemContent },
        ...buildRequestMessages(historyWithUser),
      ];

      try {
        await streamChatCompletion(
          {
            alias: selectedAlias,
            employeeId,
            messages: outgoing,
            references: selectedBot.references,
            service: selectedBot.id,
          },
          {
            onMeta(patch) {
              setMessagesByBot((prev) => ({
                ...prev,
                [botId]: (prev[botId] ?? []).map((m) =>
                  m.id === userMsg.id ? { ...m, maskedNote: patch.maskedNote } : m,
                ),
              }));
              patchAssistant((m) => ({
                ...m,
                meta: m.meta
                  ? {
                      ...m.meta,
                      requestId: patch.requestId ?? m.meta.requestId,
                      ignoredParams: patch.ignoredParams ?? m.meta.ignoredParams,
                    }
                  : undefined,
              }));
            },
            onModel(modelName) {
              patchAssistant((m) => ({
                ...m,
                meta: m.meta ? { ...m.meta, actualModel: modelName } : undefined,
              }));
            },
            onText(delta) {
              patchAssistant((m) => ({ ...m, content: m.content + delta }));
              scrollToBottom();
            },
            onUsage(usage) {
              patchAssistant((m) => ({
                ...m,
                meta: m.meta ? { ...m.meta, usage } : undefined,
              }));
            },
            onRestart(newModel) {
              patchAssistant((m) => ({
                ...m,
                content: "",
                meta: m.meta
                  ? { ...m.meta, restarted: true, actualModel: newModel ?? m.meta.actualModel }
                  : undefined,
              }));
            },
          },
          controller.signal,
        );

        patchAssistant((m) => ({ ...m, status: "done" }));
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          patchAssistant((m) => ({ ...m, status: "stopped" }));
        } else {
          const errorInfo =
            err instanceof GatewayError
              ? err.info
              : mapGatewayError(
                  0,
                  "network_error",
                  err instanceof Error
                    ? err.message
                    : "서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.",
                );

          setMessagesByBot((prev) => ({
            ...prev,
            [botId]: (prev[botId] ?? []).map((m) => {
              if (m.id === userMsg.id && errorInfo.excludeFromHistory) {
                return { ...m, excludedFromHistory: true };
              }
              if (m.id === assistantId) {
                return {
                  ...m,
                  status: "error",
                  meta: m.meta ? { ...m.meta, error: errorInfo } : undefined,
                };
              }
              return m;
            }),
          }));
        }
      } finally {
        abortRef.current = null;
        setStreamingBotId(null);
        scrollToBottom();
      }
    },
    [
      selectedBot,
      input,
      streamingBotId,
      hasModels,
      messagesByBot,
      setMessagesByBot,
      selectedAlias,
      employeeId,
      scrollToBottom,
      onRefreshAliases,
    ],
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!isStreamingActive && input.trim()) {
        void sendMessage();
      }
    }
  };

  return (
    <aside
      className="chatbot-split-pane"
      aria-label={selectedBot ? `${selectedBot.team} ${selectedBot.name}` : "사내 챗봇 목록"}
    >
      {!selectedBot ? (
        <>
          <header className="chatbot-phone-header">
            <div className="chatbot-header-title">
              <span className="chatbot-header-logo">
                <Bot size={16} />
              </span>
              <div>
                <strong>사내 챗봇</strong>
                <span>부서별 업무 도우미 선택</span>
              </div>
            </div>
            <button
              type="button"
              className="chatbot-icon-btn"
              onClick={handleClose}
              aria-label="챗봇 분할 화면 닫기"
              title="분할 화면 닫기"
            >
              <X size={16} />
            </button>
          </header>

          <div className="chatbot-split-list-wrap">
            <ChatbotListContent messagesByBot={messagesByBot} onSelectBot={onSelectBot} />
          </div>
        </>
      ) : (
        <>
          <header className="chatbot-phone-header">
            <div className="chatbot-header-left">
              <button
                type="button"
                className="chatbot-icon-btn"
                onClick={handleBackToList}
                aria-label="다른 챗봇 선택"
                title="다른 챗봇 선택"
              >
                <ChevronLeft size={18} />
              </button>
              <span className={`chatbot-avatar small accent-${selectedBot.accent}`}>
                {renderBotIcon(selectedBot.icon, 15)}
              </span>
              <div className="chatbot-header-title-text">
                <strong>{selectedBot.name}</strong>
                <span>{selectedBot.team}</span>
              </div>
            </div>
            <div className="chatbot-header-actions">
              {activeMessages.length > 0 && (
                <button
                  type="button"
                  className="chatbot-icon-btn"
                  onClick={handleResetChat}
                  aria-label="대화 초기화"
                  title="대화 초기화"
                >
                  <RotateCcw size={14} />
                </button>
              )}
              <button
                type="button"
                className="chatbot-icon-btn"
                onClick={handleClose}
                aria-label="챗봇 분할 화면 닫기"
                title="분할 화면 닫기"
              >
                <X size={16} />
              </button>
            </div>
          </header>

          <div className="chatbot-chat-body" ref={scrollRef}>
            <div className="chatbot-chat-inner">
              <div className="chatbot-msg-row assistant">
                <span className={`chatbot-mini-badge accent-${selectedBot.accent}`}>
                  {renderBotIcon(selectedBot.icon, 12)}
                </span>
                <div className="chatbot-bubble assistant greeting">{selectedBot.greeting}</div>
              </div>

              {activeMessages.length === 0 && (
                <div className="chatbot-quick-chips">
                  {selectedBot.quickPrompts.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="chatbot-quick-chip"
                      onClick={() => void sendMessage(prompt)}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              )}

              {activeMessages.map((msg) => {
                if (msg.role === "user") {
                  return (
                    <div key={msg.id} className="chatbot-msg-row user">
                      <div
                        className={`chatbot-bubble user ${msg.excludedFromHistory ? "excluded" : ""}`}
                      >
                        {msg.content}
                      </div>
                      {msg.excludedFromHistory && (
                        <span className="chatbot-excluded-note">보안 차단으로 기록 제외됨</span>
                      )}
                      {msg.maskedNote && <span className="masked-note">{msg.maskedNote}</span>}
                    </div>
                  );
                }

                const err = msg.meta?.error;
                return (
                  <div key={msg.id} className="chatbot-msg-row assistant">
                    <span className={`chatbot-mini-badge accent-${selectedBot.accent}`}>
                      {renderBotIcon(selectedBot.icon, 12)}
                    </span>
                    <div className="chatbot-assistant-col">
                      {err ? (
                        <div className="chatbot-error-bubble">
                          <div className="chatbot-error-head">
                            <AlertTriangle size={13} />
                            <strong>{err.title}</strong>
                          </div>
                          <p>{err.guidance || err.message}</p>
                        </div>
                      ) : msg.content ? (
                        <div className="chatbot-bubble assistant">
                          <MarkdownContent content={msg.content} />
                          {msg.status === "streaming" && <span className="typing-caret" />}
                        </div>
                      ) : (
                        <div className="chatbot-bubble assistant typing">
                          <span className="typing-dots">
                            <i />
                            <i />
                            <i />
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="chatbot-composer-wrap">
            <div className="chatbot-composer-inner">
              <div className="chatbot-composer">
                <textarea
                  ref={inputRef}
                  rows={1}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder={`${selectedBot.name}에게 물어보세요...`}
                />
                {isStreamingActive ? (
                  <button
                    type="button"
                    className="chatbot-send-btn stop"
                    onClick={stopStreaming}
                    aria-label="답변 중지"
                  >
                    <Square size={12} fill="currentColor" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="chatbot-send-btn"
                    disabled={!input.trim()}
                    onClick={() => void sendMessage()}
                    aria-label="메시지 전송"
                  >
                    <ArrowUp size={15} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </aside>
  );
}
