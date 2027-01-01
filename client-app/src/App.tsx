import { Briefcase, Code2, Link2, PanelLeft } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChatbotLauncher, ChatbotSplitPane } from "./components/ChatbotWidget";
import { McpAccountsModal } from "./components/McpAccountsModal";
import { Composer } from "./components/Composer";
import { GitHubModal } from "./components/GitHubModal";
import { MessageItem } from "./components/MessageItem";
import { ProjectModal } from "./components/ProjectModal";
import { LoginTimer } from "./components/LoginTimer";
import { Sidebar } from "./components/Sidebar";
import { WelcomeScreen } from "./components/WelcomeScreen";
import {
  buildRequestMessages,
  GatewayError,
  loadClientAliases,
  loadClientConfig,
  mapGatewayError,
  type OutgoingMessage,
  pickAvailableAlias,
  streamChatCompletion,
} from "./lib/gateway";
import {
  connectGitHubRepo,
  getGitHubAuthStatus,
  readGitHubFileAsReference,
} from "./lib/github";
import { loadUsage } from "./lib/session";
import { DEPARTMENT_CHATBOTS, type DepartmentChatbot } from "./lib/chatbots";
import {
  loadPrefs,
  loadProjects,
  loadThreads,
  savePrefs,
  saveProjects,
  saveThreads,
} from "./lib/storage";
import {
  buildWorkspaceFromFileList,
  buildWorkspaceTreeSummary,
  canUseNativeDirectoryPicker,
  findMatchingWorkspaceFiles,
  formatPromptWithContext,
  pickLocalWorkspace,
  readLocalFileAsReference,
} from "./lib/workspace";
import type {
  AliasLoadStatus,
  ChatMessage,
  ChatThread,
  Employee,
  MyUsage,
  GatewayEventItem,
  GitHubAuthStatus,
  GitHubConnection,
  LocalWorkspaceState,
  PersonaMode,
  PrismReference,
  Project,
  UserPreferences,
  WorkspaceFileEntry,
} from "./types";

const GLOBAL_SCOPE = "__global__";

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function summarizeTitle(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > 32 ? `${clean.slice(0, 32)}…` : clean || "새 대화";
}

export function App({ employee }: { employee: Employee }) {
  const [prefs, setPrefs] = useState<UserPreferences>(() => loadPrefs());
  const [projects, setProjects] = useState<Project[]>(() => loadProjects());
  const [threads, setThreads] = useState<ChatThread[]>(() => loadThreads());

  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);

  const [persona, setPersona] = useState<PersonaMode>("employee");
  const lastSelectionByPersona = useRef<
    Record<PersonaMode, { projectId: string | null; threadId: string | null }>
  >({
    developer: { projectId: null, threadId: null },
    employee: { projectId: null, threadId: null },
  });
  const [input, setInput] = useState("");
  const [references, setReferences] = useState<PrismReference[]>([]);

  // Managed server-side client config (no end-user setup required)
  const [aliases, setAliases] = useState<string[]>([]);
  const [aliasStatus, setAliasStatus] = useState<AliasLoadStatus>("loading");
  const [modelAlias, setModelAlias] = useState("");
  const defaultAliasRef = useRef("");

  // Per-project (or global) live workspace & GitHub connections
  const [workspacesByScope, setWorkspacesByScope] = useState<Record<string, LocalWorkspaceState>>(
    {},
  );
  const [githubByScope, setGithubByScope] = useState<Record<string, GitHubConnection>>({});
  const [githubAuth, setGithubAuth] = useState<GitHubAuthStatus>({
    connected: false,
    source: "none",
    oauthConfigured: false,
    localGhSupported: false,
  });

  const [githubModalOpen, setGithubModalOpen] = useState(false);
  const [mcpAccountsOpen, setMcpAccountsOpen] = useState(false);
  const [mcpEnabled, setMcpEnabled] = useState(true);
  const [mcpToolCount, setMcpToolCount] = useState(0);
  const [projectModalState, setProjectModalState] = useState<{
    open: boolean;
    project: Project | null;
  }>({ open: false, project: null });

  const [loadingFilePath, setLoadingFilePath] = useState<string | null>(null);
  const [workspaceNotice, setWorkspaceNotice] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => window.innerWidth >= 960);

  // Split-screen department chatbot state
  const [chatbotPickerOpen, setChatbotPickerOpen] = useState(false);
  const [chatbotSplitOpen, setChatbotSplitOpen] = useState(false);
  const [selectedChatbotId, setSelectedChatbotId] = useState<string | null>(null);
  const [chatbotMessagesByBot, setChatbotMessagesByBot] = useState<Record<string, ChatMessage[]>>(
    {},
  );
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [resizingSplit, setResizingSplit] = useState(false);
  const workspaceBodyRef = useRef<HTMLDivElement>(null);

  const [streaming, setStreaming] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fallbackDirInputRef = useRef<HTMLInputElement>(null);

  const personaProjects = useMemo(
    () => projects.filter((p) => (p.persona || "developer") === persona),
    [projects, persona],
  );

  const personaThreads = useMemo(
    () => threads.filter((t) => t.persona === persona),
    [threads, persona],
  );

  const activeThread = useMemo(
    () => personaThreads.find((t) => t.id === activeThreadId) ?? null,
    [personaThreads, activeThreadId],
  );

  const effectiveProjectId = activeThread?.projectId ?? activeProjectId;
  const activeProject = useMemo(
    () =>
      effectiveProjectId
        ? personaProjects.find((p) => p.id === effectiveProjectId) ?? null
        : null,
    [personaProjects, effectiveProjectId],
  );

  const handleSwitchPersona = useCallback(
    (nextPersona: PersonaMode) => {
      if (nextPersona === persona) return;
      abortRef.current?.abort();
      setStreaming(false);
      // Remember current persona's active project/thread before switching
      lastSelectionByPersona.current[persona] = {
        projectId: activeProjectId,
        threadId: activeThreadId,
      };
      const restored = lastSelectionByPersona.current[nextPersona];
      setPersona(nextPersona);
      setActiveProjectId(restored.projectId);
      setActiveThreadId(restored.threadId);
      setReferences([]);
      setInput("");
    },
    [persona, activeProjectId, activeThreadId],
  );

  const scopeKey = effectiveProjectId || GLOBAL_SCOPE;
  const localWorkspace = workspacesByScope[scopeKey] ?? null;
  const githubConn = githubByScope[scopeKey] ?? null;
  const employeeId = employee.employee_no;

  const [usage, setUsage] = useState<MyUsage | null>(null);
  const [consoleUrl, setConsoleUrl] = useState("");
  // 답변이 끝난 뒤에 비용이 정산되므로 조금 기다렸다 읽는다
  useEffect(() => {
    if (streaming) return;
    const t = window.setTimeout(() => void loadUsage().then(setUsage), 1000);
    return () => window.clearTimeout(t);
  }, [streaming]);
  // 콘솔에서 한도를 신청하고 돌아오면 새 한도를 보여 준다
  useEffect(() => {
    const update = () => void loadUsage().then((found) => found && setUsage(found));
    window.addEventListener("focus", update);
    return () => window.removeEventListener("focus", update);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = prefs.theme;
    savePrefs(prefs);
  }, [prefs]);

  useEffect(() => {
    saveProjects(projects);
  }, [projects]);

  useEffect(() => {
    saveThreads(threads);
  }, [threads]);

  useEffect(() => {
    if (!workspaceNotice) return;
    const t = window.setTimeout(() => setWorkspaceNotice(null), 4000);
    return () => window.clearTimeout(t);
  }, [workspaceNotice]);

  const refreshMcpToolCount = useCallback(() => {
    fetch("/api/client/agent/tools", { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (Array.isArray(d?.tools)) {
          setMcpToolCount(d.tools.length);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    refreshMcpToolCount();
  }, [refreshMcpToolCount]);

  const handleSplitPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    setResizingSplit(true);
    const body = workspaceBodyRef.current;
    if (!body) return;

    const onPointerMove = (moveEvent: PointerEvent) => {
      const rect = body.getBoundingClientRect();
      if (rect.width <= 0) return;
      const minPanePx = Math.min(280, rect.width * 0.3);
      const minRatio = Math.max(0.22, minPanePx / rect.width);
      const maxRatio = Math.min(0.78, 1 - minRatio);
      const raw = (moveEvent.clientX - rect.left) / rect.width;
      const clamped = Math.min(maxRatio, Math.max(minRatio, raw));
      setSplitRatio(clamped);
    };

    const onPointerUp = () => {
      setResizingSplit(false);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
  }, []);

  const handleSplitKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setSplitRatio((r) => Math.max(0.25, Number((r - 0.05).toFixed(2))));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setSplitRatio((r) => Math.min(0.75, Number((r + 0.05).toFixed(2))));
    } else if (e.key === "Home") {
      e.preventDefault();
      setSplitRatio(0.5);
    }
  }, []);

  const refreshAliases = useCallback(async () => {
    const res = await loadClientAliases();
    setAliases(res.aliases);
    setAliasStatus(res.status);
    setModelAlias((prev) =>
      pickAvailableAlias(res.aliases, [prev, prefs.selectedAlias, defaultAliasRef.current]),
    );
  }, [prefs.selectedAlias]);

  const openChatbot = useCallback(
    (bot: DepartmentChatbot) => {
      setSelectedChatbotId(bot.id);
      setChatbotPickerOpen(false);
      if (!chatbotSplitOpen) setSplitRatio(0.5);
      setChatbotSplitOpen(true);
      if (aliasStatus !== "ok") void refreshAliases();
    },
    [aliasStatus, chatbotSplitOpen, refreshAliases],
  );

  // Load managed server config, available aliases, and GitHub auth on startup
  useEffect(() => {
    let cancelled = false;
    Promise.all([loadClientConfig(), loadClientAliases()]).then(([cfg, res]) => {
      if (cancelled) return;
      defaultAliasRef.current = cfg.modelAlias;
      setConsoleUrl(cfg.consoleUrl ?? "");
      setAliases(res.aliases);
      setAliasStatus(res.status);
      setModelAlias((prev) =>
        pickAvailableAlias(res.aliases, [prefs.selectedAlias, prev, cfg.modelAlias]),
      );
    });
    getGitHubAuthStatus().then((st) => {
      if (!cancelled) setGithubAuth(st);
    });
    return () => {
      cancelled = true;
    };
  }, [prefs.selectedAlias]);

  // Auto-reconnect saved GitHub repo when entering a project
  useEffect(() => {
    if (!activeProject?.githubRepo || githubByScope[activeProject.id]) return;
    let cancelled = false;
    const { owner, repo, branch } = activeProject.githubRepo;
    connectGitHubRepo({
      repoInput: `${owner}/${repo}`,
      branch,
      authSource: githubAuth.source === "none" ? "public" : githubAuth.source,
    })
      .then((conn) => {
        if (!cancelled) {
          setGithubByScope((prev) => ({ ...prev, [activeProject.id]: conn }));
        }
      })
      .catch(() => {
        // silent background retry
      });
    return () => {
      cancelled = true;
    };
  }, [activeProject, githubAuth.source, githubByScope]);

  const handleNewChat = useCallback((projectId?: string) => {
    abortRef.current?.abort();
    setStreaming(false);
    setActiveThreadId(null);
    setActiveProjectId(projectId ?? null);
    setInput("");
    setReferences([]);
    if (window.innerWidth < 960) setSidebarOpen(false);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        handleNewChat(activeProjectId ?? undefined);
      } else if (e.key === "Escape") {
        if (githubModalOpen) setGithubModalOpen(false);
        if (projectModalState.open) setProjectModalState({ open: false, project: null });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleNewChat, activeProjectId, githubModalOpen, projectModalState.open]);

  const scrollToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, []);

  const updateThread = useCallback(
    (threadId: string, updater: (thread: ChatThread) => ChatThread) => {
      setThreads((prev) => prev.map((t) => (t.id === threadId ? updater(t) : t)));
    },
    [],
  );

  const ensureProjectForCodebase = useCallback(
    (
      name: string,
      patch: Partial<Pick<Project, "localFolderName" | "localBranch" | "githubRepo">>,
    ): string => {
      if (effectiveProjectId) {
        setProjects((prev) =>
          prev.map((p) =>
            p.id === effectiveProjectId ? { ...p, ...patch, updatedAt: Date.now() } : p,
          ),
        );
        return effectiveProjectId;
      }

      const existing = personaProjects.find(
        (p) => p.name.toLowerCase() === name.toLowerCase(),
      );
      if (existing) {
        setProjects((prev) =>
          prev.map((p) =>
            p.id === existing.id ? { ...p, ...patch, updatedAt: Date.now() } : p,
          ),
        );
        setActiveProjectId(existing.id);
        return existing.id;
      }

      const newId = makeId("prj");
      const created: Project = {
        id: newId,
        persona,
        name,
        instructions: "",
        references: [],
        ...patch,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      setProjects((prev) => [created, ...prev]);
      setActiveProjectId(newId);
      return newId;
    },
    [effectiveProjectId, personaProjects, persona],
  );

  const attachLocalWorkspace = useCallback(
    (ws: LocalWorkspaceState) => {
      const targetProjectId = ensureProjectForCodebase(ws.name, {
        localFolderName: ws.name,
        localBranch: ws.branch,
      });
      setWorkspacesByScope((prev) => ({ ...prev, [targetProjectId]: ws }));
      setWorkspaceNotice(
        `프로젝트 '${ws.name}'에 로컬 폴더 연결됨 (${ws.files.length}개 파일${ws.branch ? `, 브랜치 ${ws.branch}` : ""})`,
      );
    },
    [ensureProjectForCodebase],
  );

  const handlePickFolder = useCallback(
    async (createNew = false) => {
      if (!canUseNativeDirectoryPicker()) {
        fallbackDirInputRef.current?.click();
        return;
      }
      try {
        const ws = await pickLocalWorkspace();
        if (!ws) return;
        if (createNew) {
          // Always match by folder name within current persona or create a new folder project
          const existing = personaProjects.find(
            (p) => p.name.toLowerCase() === ws.name.toLowerCase(),
          );
          if (existing) {
            setProjects((prev) =>
              prev.map((p) =>
                p.id === existing.id
                  ? { ...p, localFolderName: ws.name, localBranch: ws.branch, updatedAt: Date.now() }
                  : p,
              ),
            );
            setActiveProjectId(existing.id);
            setActiveThreadId(null);
            setWorkspacesByScope((prev) => ({ ...prev, [existing.id]: ws }));
          } else {
            const newId = makeId("prj");
            const created: Project = {
              id: newId,
              persona,
              name: ws.name,
              instructions: "",
              references: [],
              localFolderName: ws.name,
              localBranch: ws.branch,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            setProjects((prev) => [created, ...prev]);
            setActiveProjectId(newId);
            setActiveThreadId(null);
            setWorkspacesByScope((prev) => ({ ...prev, [newId]: ws }));
          }
          setWorkspaceNotice(
            `폴더 '${ws.name}' 열림 (${ws.files.length}개 파일${ws.branch ? `, 브랜치 ${ws.branch}` : ""})`,
          );
          return;
        }
        attachLocalWorkspace(ws);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setWorkspaceNotice(err instanceof Error ? err.message : "폴더를 열지 못했습니다.");
      }
    },
    [attachLocalWorkspace, personaProjects, persona],
  );

  const handleFallbackDirectoryChange = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const ws = buildWorkspaceFromFileList(files);
    if (ws) attachLocalWorkspace(ws);
    if (fallbackDirInputRef.current) fallbackDirInputRef.current.value = "";
  };

  const handleToggleWorkspaceFile = useCallback(
    async (entry: WorkspaceFileEntry) => {
      const existing = references.find(
        (r) => r.source === entry.source && r.path === entry.path,
      );
      if (existing) {
        setReferences((prev) => prev.filter((r) => r.id !== existing.id));
        return;
      }

      const key = `${entry.source}:${entry.path}`;
      setLoadingFilePath(key);
      try {
        let ref: PrismReference;
        if (entry.source === "local" && localWorkspace) {
          ref = await readLocalFileAsReference(localWorkspace, entry);
        } else if (entry.source === "github" && githubConn) {
          ref = await readGitHubFileAsReference(githubConn, entry);
        } else {
          return;
        }
        setReferences((prev) => [...prev.filter((r) => r.id !== ref.id), ref]);
      } catch (err) {
        setWorkspaceNotice(
          err instanceof Error ? err.message : `파일을 읽지 못했습니다: ${entry.path}`,
        );
      } finally {
        setLoadingFilePath(null);
      }
    },
    [references, localWorkspace, githubConn],
  );

  const runCompletion = useCallback(
    async (
      threadId: string,
      historyBeforeAssistant: ChatMessage[],
      userMessageId: string,
      requestAlias: string,
      activeRefs: PrismReference[],
      activePersona: PersonaMode,
      projectForTurn: Project | null,
      fresh = false,
    ) => {
      const startedAt = performance.now();
      const assistantId = makeId("msg");

      // Auto-read workspace folder tree + relevant files mentioned in the prompt
      const activeScope = projectForTurn?.id || GLOBAL_SCOPE;
      const scopeLocal = workspacesByScope[activeScope] ?? null;
      const scopeGh = githubByScope[activeScope] ?? null;

      let workspaceTreeSummary: string | undefined;
      if (scopeLocal) {
        workspaceTreeSummary = buildWorkspaceTreeSummary(
          scopeLocal.name,
          scopeLocal.branch,
          scopeLocal.files,
        );
      } else if (scopeGh) {
        workspaceTreeSummary = buildWorkspaceTreeSummary(
          `${scopeGh.owner}/${scopeGh.repo}`,
          scopeGh.branch,
          scopeGh.files,
        );
      }

      const latestUserPrompt =
        [...historyBeforeAssistant].reverse().find((m) => m.role === "user")?.content || "";

      const mergedRefsMap = new Map<string, PrismReference>();
      for (const r of projectForTurn?.references ?? []) mergedRefsMap.set(r.id, r);
      for (const r of activeRefs) mergedRefsMap.set(r.id, r);

      // Automatically read files referenced in prompt (or overview files) from the active working folder
      if (latestUserPrompt && (scopeLocal || scopeGh)) {
        const candidateFiles = scopeLocal ? scopeLocal.files : scopeGh!.files;
        const autoMatched = findMatchingWorkspaceFiles(latestUserPrompt, candidateFiles, 4);
        for (const entry of autoMatched) {
          const alreadyIncluded = Array.from(mergedRefsMap.values()).some(
            (r) => r.path === entry.path,
          );
          if (alreadyIncluded) continue;
          try {
            const loaded = scopeLocal
              ? await readLocalFileAsReference(scopeLocal, entry)
              : await readGitHubFileAsReference(scopeGh!, entry);
            mergedRefsMap.set(loaded.id, loaded);
          } catch {
            // ignore unreadable auto-matched file
          }
        }
      }

      const mergedRefs = Array.from(mergedRefsMap.values());

      const initialEvents: GatewayEventItem[] = [
        { timeMs: 0, label: "요청 전송", kind: "info" },
      ];

      const assistantPlaceholder: ChatMessage = {
        id: assistantId,
        role: "assistant",
        content: "",
        createdAt: Date.now(),
        status: "streaming",
        meta: {
          requestedAlias: requestAlias,
          user: employeeId,
          referenceCount: mergedRefs.length,
          referenceIds: mergedRefs.map((r) => r.id),
          events: initialEvents,
        },
      };

      updateThread(threadId, (t) => ({
        ...t,
        updatedAt: Date.now(),
        messages: [...historyBeforeAssistant, assistantPlaceholder],
      }));
      setStreaming(true);
      scrollToBottom();

      const controller = new AbortController();
      abortRef.current = controller;

      const patchAssistant = (fn: (m: ChatMessage) => ChatMessage) => {
        updateThread(threadId, (t) => ({
          ...t,
          updatedAt: Date.now(),
          messages: t.messages.map((m) => (m.id === assistantId ? fn(m) : m)),
        }));
      };

      const baseOutgoing = buildRequestMessages(historyBeforeAssistant);
      const outgoing: OutgoingMessage[] = [];

      const systemParts: string[] = [];
      if (activePersona === "developer" && (mergedRefs.length > 0 || workspaceTreeSummary)) {
        systemParts.push(
          "당신은 현재 연결된 작업 폴더 안에서 사내 개발자와 함께 작업하는 시니어 소프트웨어 엔지니어입니다. 폴더 구조와 파일 내용을 근거로 정확한 파일 경로, 원인 분석, 실행 가능한 코드 변경안을 한국어로 제시하세요.",
        );
      }
      if (projectForTurn?.instructions) {
        systemParts.push(`[프로젝트 '${projectForTurn.name}' 지침]\n${projectForTurn.instructions}`);
      }
      if (systemParts.length > 0) {
        outgoing.push({ role: "system", content: systemParts.join("\n\n") });
      }

      baseOutgoing.forEach((msg, idx) => {
        if (
          idx === baseOutgoing.length - 1 &&
          msg.role === "user" &&
          (mergedRefs.length > 0 || workspaceTreeSummary)
        ) {
          outgoing.push({
            role: "user",
            content: formatPromptWithContext(msg.content, mergedRefs, workspaceTreeSummary),
          });
        } else {
          outgoing.push(msg);
        }
      });

      const callbacks = {
        onMeta(patch: { requestId?: string; ignoredParams?: string[]; maskedNote?: string }) {
          updateThread(threadId, (t) => ({
            ...t,
            messages: t.messages.map((m) =>
              m.id === userMessageId ? { ...m, maskedNote: patch.maskedNote } : m,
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
        onModel(modelName: string) {
          patchAssistant((m) => ({
            ...m,
            meta: m.meta ? { ...m.meta, actualModel: modelName } : undefined,
          }));
        },
        onText(delta: string) {
          patchAssistant((m) => ({
            ...m,
            content: m.content + delta,
          }));
        },
        onUsage(usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) {
          patchAssistant((m) => ({
            ...m,
            meta: m.meta ? { ...m.meta, usage } : undefined,
          }));
        },
        onRestart(newModel?: string) {
          patchAssistant((m) => ({
            ...m,
            content: "",
            meta: m.meta
              ? {
                  ...m.meta,
                  restarted: true,
                  actualModel: newModel ?? m.meta.actualModel,
                }
              : undefined,
          }));
        },
      };

      try {
        if (mcpEnabled) {
          const resp = await fetch("/api/client/agent/run", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model: requestAlias,
              messages: outgoing,
              references: mergedRefs.map((r) => ({ id: r.id, version: r.version, text: r.text })),
            }),
            signal: controller.signal,
          });
          if (!resp.ok || !resp.body) {
            const errData = await resp.json().catch(() => null);
            throw new GatewayError(
              mapGatewayError(
                resp.status,
                errData?.error?.code || "agent_error",
                errData?.error?.message || `MCP 에이전트 요청 실패 (HTTP ${resp.status})`,
              ),
            );
          }

          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let agentErr: { code?: string; message: string } | null = null;

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split("\n\n");
            buffer = blocks.pop() || "";

            for (const block of blocks) {
              let eventName = "message";
              const dataLines: string[] = [];
              for (const line of block.split("\n")) {
                if (line.startsWith("event:")) eventName = line.slice(6).trim();
                else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
              }
              if (dataLines.length === 0) continue;
              let payload: Record<string, unknown>;
              try {
                payload = JSON.parse(dataLines.join("\n"));
              } catch {
                continue;
              }

              if (eventName === "start") {
                patchAssistant((m) => ({
                  ...m,
                  meta: m.meta ? { ...m.meta, runId: String(payload.runId || "") } : undefined,
                }));
              } else if (eventName === "status") {
                const statusMsg = String(payload.message || "");
                patchAssistant((m) => ({
                  ...m,
                  meta: m.meta ? { ...m.meta, agentStatus: statusMsg } : undefined,
                }));
              } else if (eventName === "tools_loaded") {
                setMcpToolCount(Number(payload.count || 0));
              } else if (eventName === "tool_call") {
                const callId = String(payload.callId || `${Date.now()}_${Math.random()}`);
                const name = String(payload.name || "");
                const args =
                  payload.arguments && typeof payload.arguments === "object"
                    ? (payload.arguments as Record<string, unknown>)
                    : undefined;
                patchAssistant((m) => ({
                  ...m,
                  meta: m.meta
                    ? {
                        ...m.meta,
                        mcpSteps: [...(m.meta.mcpSteps ?? []), { callId, name, status: "running", arguments: args }],
                      }
                    : undefined,
                }));
                scrollToBottom();
              } else if (eventName === "tool_result") {
                const callId = String(payload.callId || "");
                const status = String(payload.status || "ok");
                const isError = Boolean(payload.isError);
                const masked = (payload.masked as Record<string, number> | null) ?? null;
                const preview = String(payload.preview || "");
                const latencyMs = typeof payload.latencyMs === "number" ? payload.latencyMs : undefined;
                const cached = Boolean(payload.cached);
                patchAssistant((m) => ({
                  ...m,
                  meta: m.meta
                    ? {
                        ...m.meta,
                        mcpSteps: (m.meta.mcpSteps ?? []).map((s) =>
                          s.callId === callId ? { ...s, status, isError, masked, preview, latencyMs, cached } : s,
                        ),
                      }
                    : undefined,
                }));
                scrollToBottom();
              } else if (eventName === "answer") {
                const content = String(payload.content || "");
                patchAssistant((m) => ({
                  ...m,
                  content,
                  meta: m.meta ? { ...m.meta, agentStatus: undefined } : undefined,
                }));
                scrollToBottom();
              } else if (eventName === "error") {
                agentErr = {
                  code: String(payload.code || "agent_error"),
                  message: String(payload.message || "요청 처리 중 오류가 발생했습니다."),
                };
              } else if (eventName === "done") {
                const pt = Number(payload.promptTokens || 0);
                const ct = Number(payload.completionTokens || 0);
                patchAssistant((m) => ({
                  ...m,
                  meta: m.meta
                    ? {
                        ...m.meta,
                        agentStatus: undefined,
                        usage: pt + ct > 0 ? { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct } : m.meta.usage,
                      }
                    : undefined,
                }));
              }
            }
          }

          if (agentErr) {
            throw new GatewayError(mapGatewayError(400, agentErr.code || "agent_error", agentErr.message));
          }
        } else {
          await streamChatCompletion(
            {
              alias: requestAlias,
              employeeId,
              messages: outgoing,
              references: mergedRefs,
              service: "general",
              fresh,
            },
            callbacks,
            controller.signal,
          );
        }

        const totalMs = Math.round(performance.now() - startedAt);
        patchAssistant((m) => ({
          ...m,
          status: "done",
          meta: m.meta ? { ...m.meta, latencyMs: totalMs } : undefined,
        }));
      } catch (err) {
        const totalMs = Math.round(performance.now() - startedAt);

        if (err instanceof DOMException && err.name === "AbortError") {
          patchAssistant((m) => ({
            ...m,
            status: "stopped",
            meta: m.meta ? { ...m.meta, latencyMs: totalMs } : undefined,
          }));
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

          updateThread(threadId, (t) => ({
            ...t,
            updatedAt: Date.now(),
            messages: t.messages.map((m) => {
              if (m.id === userMessageId && errorInfo.excludeFromHistory) {
                return { ...m, excludedFromHistory: true };
              }
              if (m.id === assistantId) {
                return {
                  ...m,
                  status: "error",
                  meta: m.meta ? { ...m.meta, latencyMs: totalMs, error: errorInfo } : undefined,
                };
              }
              return m;
            }),
          }));
        }
      } finally {
        abortRef.current = null;
        setStreaming(false);
        scrollToBottom();
      }
    },
    [employeeId, workspacesByScope, githubByScope, mcpEnabled, updateThread, scrollToBottom],
  );

  const sendPrompt = useCallback(
    (overrideText?: string) => {
      const text = (overrideText ?? input).trim();
      if (!text || streaming || !modelAlias || aliases.length === 0) return;

      const attachedFiles =
        references.length > 0
          ? references.map((r) => ({
              id: r.id,
              source: r.source || ("manual" as const),
              lines: r.lines,
            }))
          : undefined;

      const userMsg: ChatMessage = {
        id: makeId("msg"),
        role: "user",
        content: text,
        createdAt: Date.now(),
        status: "done",
        attachedFiles,
      };

      setInput("");

      if (activeThread) {
        const nextHistory = [...activeThread.messages, userMsg];
        updateThread(activeThread.id, (t) => ({
          ...t,
          alias: modelAlias,
          updatedAt: Date.now(),
          messages: nextHistory,
        }));
        void runCompletion(
          activeThread.id,
          nextHistory,
          userMsg.id,
          modelAlias,
          references,
          persona,
          activeProject,
        );
      } else {
        const newThreadId = makeId("thr");
        const newThread: ChatThread = {
          id: newThreadId,
          projectId: activeProject?.id,
          title: summarizeTitle(text),
          persona,
          alias: modelAlias,
          messages: [userMsg],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        setThreads((prev) => [newThread, ...prev]);
        setActiveThreadId(newThreadId);
        void runCompletion(
          newThreadId,
          [userMsg],
          userMsg.id,
          modelAlias,
          references,
          persona,
          activeProject,
        );
      }
    },
    [
      input,
      streaming,
      activeThread,
      modelAlias,
      aliases.length,
      persona,
      references,
      activeProject,
      updateThread,
      runCompletion,
    ],
  );

  const handleRetryLast = useCallback(() => {
    if (!activeThread || streaming || !modelAlias || aliases.length === 0) return;
    const msgs = activeThread.messages;
    if (msgs.length === 0) return;

    const lastIdx = msgs.length - 1;
    const trimmed = msgs[lastIdx].role === "assistant" ? msgs.slice(0, lastIdx) : msgs;
    const lastUser = [...trimmed].reverse().find((m) => m.role === "user");
    if (!lastUser) return;

    void runCompletion(
      activeThread.id,
      trimmed,
      lastUser.id,
      modelAlias,
      references,
      persona,
      activeProject,
      true,
    );
  }, [
    activeThread,
    streaming,
    modelAlias,
    aliases.length,
    references,
    persona,
    activeProject,
    runCompletion,
  ]);

  const handleSelectThread = (id: string) => {
    const found = threads.find((t) => t.id === id);
    if (!found) return;
    abortRef.current?.abort();
    setStreaming(false);
    setActiveThreadId(id);
    setActiveProjectId(found.projectId ?? null);
    setPersona(found.persona);
    if (window.innerWidth < 960) setSidebarOpen(false);
  };

  const handleSelectProject = (projectId: string) => {
    abortRef.current?.abort();
    setStreaming(false);
    setActiveProjectId(projectId);
    setActiveThreadId(null);
    setReferences([]);
    if (window.innerWidth < 960) setSidebarOpen(false);
  };

  const handleSaveProject = (data: {
    id?: string;
    name: string;
    instructions: string;
    references: PrismReference[];
    pickedWorkspace?: LocalWorkspaceState | null;
    clearLocalFolder?: boolean;
  }) => {
    const ws = data.pickedWorkspace ?? null;
    if (data.id) {
      setProjects((prev) =>
        prev.map((p) =>
          p.id === data.id
            ? {
                ...p,
                name: data.name,
                instructions: data.instructions,
                references: data.references,
                localFolderName: data.clearLocalFolder
                  ? undefined
                  : ws
                    ? ws.name
                    : p.localFolderName,
                localBranch: data.clearLocalFolder
                  ? undefined
                  : ws
                    ? ws.branch
                    : p.localBranch,
                updatedAt: Date.now(),
              }
            : p,
        ),
      );
      if (data.clearLocalFolder) {
        setWorkspacesByScope((prev) => {
          const copy = { ...prev };
          delete copy[data.id!];
          return copy;
        });
      } else if (ws) {
        setWorkspacesByScope((prev) => ({ ...prev, [data.id!]: ws }));
      }
      setWorkspaceNotice(`프로젝트 '${data.name}' 설정을 저장했습니다.`);
    } else {
      const newId = makeId("prj");
      const created: Project = {
        id: newId,
        persona,
        name: data.name,
        instructions: data.instructions,
        references: data.references,
        localFolderName: ws?.name,
        localBranch: ws?.branch,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      setProjects((prev) => [created, ...prev]);
      if (ws) {
        setWorkspacesByScope((prev) => ({ ...prev, [newId]: ws }));
      }
      setActiveProjectId(newId);
      setActiveThreadId(null);
      setWorkspaceNotice(
        ws
          ? `작업 폴더 '${ws.name}'로 프로젝트 '${data.name}'을 시작했습니다 (${ws.files.length}개 파일).`
          : `새 프로젝트 '${data.name}'을 만들었습니다.`,
      );
    }
  };

  const handleDeleteProject = (projectId: string) => {
    setProjects((prev) => prev.filter((p) => p.id !== projectId));
    setThreads((prev) =>
      prev.map((t) => (t.projectId === projectId ? { ...t, projectId: undefined } : t)),
    );
    if (activeProjectId === projectId) {
      setActiveProjectId(null);
    }
    setWorkspaceNotice("프로젝트를 삭제했습니다. 안의 대화는 최근 대화로 옮겨졌습니다.");
  };

  const handleDeleteThread = (id: string) => {
    setThreads((prev) => prev.filter((t) => t.id !== id));
    if (activeThreadId === id) {
      setActiveThreadId(null);
    }
  };

  return (
    <div className="app-shell">
      <input
        ref={fallbackDirInputRef}
        type="file"
        hidden
        multiple
        webkitdirectory=""
        onChange={(e) => handleFallbackDirectoryChange(e.target.files)}
      />

      <Sidebar
        open={sidebarOpen}
        persona={persona}
        theme={prefs.theme}
        employee={employee}
        usage={usage}
        projects={personaProjects}
        threads={personaThreads}
        activeProjectId={activeProject?.id ?? null}
        activeThreadId={activeThread?.id ?? null}
        onNewChat={handleNewChat}
        onSelectProject={handleSelectProject}
        onCreateProject={() => setProjectModalState({ open: true, project: null })}
        onEditProject={(project) => setProjectModalState({ open: true, project })}
        onSelectThread={handleSelectThread}
        onDeleteThread={handleDeleteThread}
        onCloseMobile={() => setSidebarOpen(false)}
        onToggleCollapse={() => setSidebarOpen(false)}
        onToggleTheme={() =>
          setPrefs((p) => ({ ...p, theme: p.theme === "dark" ? "light" : "dark" }))
        }
        consoleUrl={consoleUrl}
      />

      <div className="workspace-main">
        <header className="topbar">
          <div className="topbar-left">
            {!sidebarOpen && (
              <button
                type="button"
                className="icon-btn"
                onClick={() => setSidebarOpen(true)}
                title="사이드바 열기"
                aria-label="사이드바 열기"
              >
                <PanelLeft size={18} />
              </button>
            )}

            {activeProject && (
              <span className="topbar-breadcrumb">
                <strong>{activeProject.name}</strong>
                {activeThread && <span className="topbar-sep">/</span>}
              </span>
            )}
            {activeThread && (
              <span className="topbar-thread-title">{activeThread.title}</span>
            )}
          </div>

          <div className="topbar-right">
            <button
              type="button"
              onClick={() => setMcpAccountsOpen(true)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                padding: "5px 10px",
                borderRadius: 8,
                border: "1px solid var(--border, #d1d5db)",
                background: "transparent",
                color: "inherit",
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
              }}
              title="내 개인 Notion · GitHub · Linear 계정을 OAuth 또는 개인 토큰으로 연결"
            >
              <Link2 size={14} />
              <span>내 MCP 연결</span>
            </button>
            <LoginTimer seconds={employee.expires_in} />
            <div className="topbar-persona-switch" role="tablist" aria-label="사용자 모드 전환">
              <button
                type="button"
                role="tab"
                aria-selected={persona === "developer"}
                className={persona === "developer" ? "active" : ""}
                onClick={() => handleSwitchPersona("developer")}
              >
                <Code2 size={13} />
                <span>사내 개발자</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={persona === "employee"}
                className={persona === "employee" ? "active" : ""}
                onClick={() => handleSwitchPersona("employee")}
              >
                <Briefcase size={13} />
                <span>사내 직원</span>
              </button>
            </div>
          </div>
        </header>

        {workspaceNotice && (
          <div className="workspace-toast" role="status">
            {workspaceNotice}
          </div>
        )}

        <div
          className={`workspace-body ${chatbotSplitOpen ? "split-active" : ""} ${resizingSplit ? "is-resizing" : ""}`}
          ref={workspaceBodyRef}
        >
          <main
            className="chat-stage"
            style={
              chatbotSplitOpen
                ? { width: `${splitRatio * 100}%`, flex: "none" }
                : undefined
            }
          >
            <div className="chat-scroll" ref={scrollRef}>
              {!activeThread ? (
                <WelcomeScreen
                  persona={persona}
                  employeeName={employee.name}
                  activeProject={activeProject}
                  localWorkspace={localWorkspace}
                  githubConn={githubConn}
                  onEditProject={(project) => setProjectModalState({ open: true, project })}
                  onPickFolder={() => void handlePickFolder(false)}
                />
              ) : (
                <div className="messages-container">
                  {activeThread.messages.map((msg, idx) => (
                    <MessageItem
                      key={msg.id}
                      message={msg}
                      canRetry={!streaming && idx === activeThread.messages.length - 1}
                      onRetry={handleRetryLast}
                    />
                  ))}
                </div>
              )}
            </div>

            <Composer
              value={input}
              persona={persona}
              selectedAlias={modelAlias}
              aliases={aliases}
              aliasStatus={aliasStatus}
              references={references}
              projectRefCount={activeProject?.references.length ?? 0}
              localWorkspace={localWorkspace}
              githubAuth={githubAuth}
              githubConn={githubConn}
              loadingFilePath={loadingFilePath}
              streaming={streaming}
              mcpEnabled={mcpEnabled}
              mcpToolCount={mcpToolCount}
              onToggleMcp={() => setMcpEnabled((prev) => !prev)}
              onChange={setInput}
              onSelectAlias={(nextAlias) => {
                setModelAlias(nextAlias);
                setPrefs((p) => ({ ...p, selectedAlias: nextAlias }));
              }}
              onRefreshAliases={() => void refreshAliases()}
              onAddReference={(ref) =>
                setReferences((prev) => [...prev.filter((r) => r.id !== ref.id), ref])
              }
              onRemoveReference={(id) =>
                setReferences((prev) => prev.filter((r) => r.id !== id))
              }
              onToggleWorkspaceFile={(entry) => void handleToggleWorkspaceFile(entry)}
              onPickFolder={() => void handlePickFolder()}
              onOpenGitHub={() => setGithubModalOpen(true)}
              onSubmit={() => sendPrompt()}
              onStop={() => abortRef.current?.abort()}
            />
          </main>

          {chatbotSplitOpen && (
            <>
              <div
                className={`split-resizer ${resizingSplit ? "dragging" : ""}`}
                role="separator"
                aria-orientation="vertical"
                aria-label="범용 채팅창과 챗봇 크기 조절"
                aria-valuenow={Math.round(splitRatio * 100)}
                aria-valuemin={25}
                aria-valuemax={75}
                tabIndex={0}
                title="드래그하여 크기 조절 (더블클릭: 50:50 초기화)"
                onPointerDown={handleSplitPointerDown}
                onDoubleClick={() => setSplitRatio(0.5)}
                onKeyDown={handleSplitKeyDown}
              >
                <span className="split-resizer-handle" />
              </div>

              <ChatbotSplitPane
                key={selectedChatbotId ?? "list"} // 다른 챗봇으로 바꾸면 나오던 답을 멈춘다
                selectedBotId={selectedChatbotId}
                messagesByBot={chatbotMessagesByBot}
                setMessagesByBot={setChatbotMessagesByBot}
                selectedAlias={pickAvailableAlias(aliases, [
                  DEPARTMENT_CHATBOTS.find((b) => b.id === selectedChatbotId)?.alias,
                  modelAlias,
                ])}
                aliases={aliases}
                employeeId={employeeId}
                onSelectBot={(bot) => {
                  setSelectedChatbotId(bot.id);
                  if (aliasStatus !== "ok") void refreshAliases();
                }}
                onShowList={() => setSelectedChatbotId(null)}
                onCloseSplit={() => {
                  setChatbotSplitOpen(false);
                  setSelectedChatbotId(null);
                }}
                onRefreshAliases={() => void refreshAliases()}
              />
            </>
          )}
        </div>
      </div>

      <ProjectModal
        key={
          projectModalState.open
            ? `project-${projectModalState.project?.id || "new"}`
            : "project-closed"
        }
        open={projectModalState.open}
        persona={persona}
        project={projectModalState.project}
        localWorkspace={
          projectModalState.project ? workspacesByScope[projectModalState.project.id] ?? null : null
        }
        githubConn={
          projectModalState.project ? githubByScope[projectModalState.project.id] ?? null : null
        }
        onSave={handleSaveProject}
        onDelete={handleDeleteProject}
        onPickFallbackFolder={() => {
          if (projectModalState.project) {
            setActiveProjectId(projectModalState.project.id);
          }
          fallbackDirInputRef.current?.click();
        }}
        onOpenGitHubForProject={() => {
          if (projectModalState.project) {
            setActiveProjectId(projectModalState.project.id);
          }
          setProjectModalState({ open: false, project: null });
          setGithubModalOpen(true);
        }}
        onClose={() => setProjectModalState({ open: false, project: null })}
      />

      <GitHubModal
        key={githubModalOpen ? "gh-open" : "gh-closed"}
        open={githubModalOpen}
        authStatus={githubAuth}
        connection={githubConn}
        localWorkspace={localWorkspace}
        onAuthChanged={setGithubAuth}
        onConnected={(conn) => {
          const targetProjectId = ensureProjectForCodebase(conn.repo, {
            githubRepo: { owner: conn.owner, repo: conn.repo, branch: conn.branch },
          });
          setGithubByScope((prev) => ({ ...prev, [targetProjectId]: conn }));
          setWorkspaceNotice(
            `프로젝트 '${conn.repo}'에 GitHub '${conn.owner}/${conn.repo}' (${conn.branch}) 연결됨`,
          );
        }}
        onDisconnect={() => {
          setGithubByScope((prev) => {
            const copy = { ...prev };
            delete copy[scopeKey];
            return copy;
          });
          if (effectiveProjectId) {
            setProjects((prev) =>
              prev.map((p) =>
                p.id === effectiveProjectId ? { ...p, githubRepo: undefined } : p,
              ),
            );
          }
          setReferences((prev) => prev.filter((r) => r.source !== "github"));
          setWorkspaceNotice("GitHub 저장소 연결을 해제했습니다.");
        }}
        onClose={() => setGithubModalOpen(false)}
      />

      <McpAccountsModal
        open={mcpAccountsOpen}
        onClose={() => setMcpAccountsOpen(false)}
        onChanged={refreshMcpToolCount}
      />

      {!chatbotSplitOpen && (
        <ChatbotLauncher
          open={chatbotPickerOpen}
          messagesByBot={chatbotMessagesByBot}
          onToggle={() => {
            const next = !chatbotPickerOpen;
            setChatbotPickerOpen(next);
            if (next && aliasStatus !== "ok") void refreshAliases();
          }}
          onClose={() => setChatbotPickerOpen(false)}
          onSelectBot={openChatbot}
        />
      )}
    </div>
  );
}
