export type PersonaMode = "developer" | "employee";
export type ThemeMode = "light" | "dark";

export interface PrismReference {
  id: string;
  version: string;
  text: string;
  source?: "local" | "github" | "upload" | "manual";
  path?: string;
  lines?: number;
}

export interface WorkspaceFileEntry {
  path: string;
  name: string;
  size: number;
  source: "local" | "github";
  sha?: string;
  // For browser File System Access API or webkitdirectory fallback
  fileHandle?: FileSystemFileHandle;
  browserFile?: File;
}

export interface LocalWorkspaceState {
  name: string;
  rootPath?: string; // Electron full path
  branch?: string;
  remoteUrl?: string;
  files: WorkspaceFileEntry[];
  loadedAt: number;
}

export interface GitHubUser {
  login: string;
  name: string;
  avatarUrl?: string;
}

export interface GitHubAuthStatus {
  connected: boolean;
  source: "oauth" | "gh" | "none";
  user?: GitHubUser;
  oauthConfigured: boolean;
  localGhSupported: boolean;
}

export interface GitHubRepoSummary {
  fullName: string;
  owner: string;
  name: string;
  defaultBranch: string;
  description: string;
  isPrivate: boolean;
  updatedAt: string;
}

export interface GitHubConnection {
  owner: string;
  repo: string;
  branch: string;
  token?: string;
  authSource?: "oauth" | "gh" | "pat" | "public";
  description?: string;
  isPrivate?: boolean;
  files: WorkspaceFileEntry[];
  connectedAt: number;
}

export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface PrismErrorInfo {
  status: number;
  code: string;
  kind?: string;
  message: string;
  retryAfterSec?: number;
  title: string;
  guidance: string;
  excludeFromHistory?: boolean;
}

export interface GatewayEventItem {
  timeMs: number;
  label: string;
  kind: "info" | "warning" | "success" | "error";
}

export interface McpStepItem {
  callId: string;
  name: string;
  status: "running" | "ok" | "blocked_permission" | "blocked_guardrail" | "upstream_error" | "timeout" | string;
  isError?: boolean;
  masked?: Record<string, number> | null;
  preview?: string;
}

export interface MessageMeta {
  requestId?: string;
  runId?: string;
  requestedAlias: string;
  actualModel?: string;
  task?: string;
  user?: string;
  ignoredParams?: string[];
  usage?: TokenUsage;
  ttftMs?: number;
  latencyMs?: number;
  restarted?: boolean;
  restartedFromModel?: string;
  referenceCount?: number;
  referenceIds?: string[];
  mcpSteps?: McpStepItem[];
  events: GatewayEventItem[];
  error?: PrismErrorInfo;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
  status: "streaming" | "done" | "stopped" | "error";
  excludedFromHistory?: boolean;
  /** 이 질문에서 가린 뒤 보낸 것. 예: "전화번호 2건, 이메일 1건 가림" */
  maskedNote?: string;
  attachedFiles?: Array<{ id: string; source: "local" | "github" | "upload" | "manual"; lines?: number }>;
  meta?: MessageMeta;
}

export interface Project {
  id: string;
  persona: PersonaMode;
  name: string;
  instructions: string;
  references: PrismReference[];
  githubRepo?: {
    owner: string;
    repo: string;
    branch: string;
  };
  localFolderName?: string;
  localBranch?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ChatThread {
  id: string;
  projectId?: string;
  title: string;
  persona: PersonaMode;
  alias: string;
  task?: string;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
}

export interface UserPreferences {
  theme: ThemeMode;
  selectedAlias?: string;
}

export interface ClientRuntimeConfig {
  modelAlias: string;
}

export type AliasLoadStatus = "loading" | "ok" | "empty" | "unreachable";

export interface ClientAliasesResult {
  aliases: string[];
  status: Exclude<AliasLoadStatus, "loading">;
}

export interface ModelHealthEntry {
  model: string;
  state: string;
}

export interface DesktopStreamCallbacks {
  onHeaders: (info: {
    status: number;
    ok: boolean;
    contentType: string;
    requestId?: string;
    ignoredParams?: string;
    masked?: string;
    retryAfter?: string;
  }) => void;
  onChunk: (text: string) => void;
  onEnd: () => void;
  onError: (message: string) => void;
}

export interface DesktopWorkspaceResult {
  canceled?: boolean;
  name?: string;
  rootPath?: string;
  branch?: string;
  remoteUrl?: string;
  files?: Array<{ path: string; name: string; size: number }>;
}

/** 로그인한 직원. console-api의 GET /auth/me와 이름이 같다 */
export interface Employee {
  employee_no: string;
  name: string;
  team: string | null;
  /** 로그인이 끝날 때까지 남은 초 */
  expires_in: number;
}

/** 이번 달에 쓴 금액과 한도(달러). 금액은 글자로 온다. 한도가 없으면 limit_usd가 비어 있다 */
export interface MyUsage {
  used_usd: string;
  limit_usd: string | null;
}

/** 내 한도를 올려 달라고 낸 신청 */
export interface MyBudgetRequest {
  id: number;
  amount_usd: string;
  reason: string;
  status: "pending" | "approved" | "rejected" | "canceled";
  approved_usd: string | null;
  /** 승인해서 바뀐 한도 */
  limit_usd: string | null;
  /** 반려한 이유 */
  comment: string | null;
}

export interface BudgetRequestCall {
  method: "GET" | "POST" | "DELETE";
  id?: number;
  body?: { amount_usd: string; reason: string };
}

export interface DesktopBridge {
  login: (body: { login_id: string; password: string }) => Promise<{ ok: boolean; detail?: unknown }>;
  logout: () => Promise<void>;
  me: () => Promise<Employee | null>;
  usage: () => Promise<MyUsage | null>;
  budgetRequests: (args: BudgetRequestCall) => Promise<{ ok: boolean; data: unknown }>;
  refresh: () => Promise<Employee | null>;
  platform: string;
  isDesktop: true;
  requestJson: (args: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
  }) => Promise<{ status: number; ok: boolean; body: string }>;
  startChatStream: (
    args: {
      url: string;
      headers: Record<string, string>;
      body: string;
    },
    callbacks: DesktopStreamCallbacks,
  ) => () => void;
  selectFolder: () => Promise<DesktopWorkspaceResult>;
  readWorkspaceFile: (args: {
    rootPath: string;
    relPath: string;
  }) => Promise<{ ok: boolean; content?: string; error?: string }>;
  githubStatus: () => Promise<GitHubAuthStatus>;
  githubListRepos: () => Promise<{
    ok: boolean;
    repos?: GitHubRepoSummary[];
    source?: "gh";
    error?: string;
  }>;
  githubProxy: (apiPath: string) => Promise<{ status: number; ok: boolean; body: string }>;
  getClientConfig: () => Promise<ClientRuntimeConfig>;
  getClientAliases: () => Promise<ClientAliasesResult>;
}

declare global {
  interface Window {
    prismDesktop?: DesktopBridge;
    showDirectoryPicker?: (options?: {
      mode?: "read" | "readwrite";
    }) => Promise<FileSystemDirectoryHandle>;
  }
}
