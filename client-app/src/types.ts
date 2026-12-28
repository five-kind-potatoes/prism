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

export interface MessageMeta {
  requestId?: string;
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
  attachedFiles?: Array<{ id: string; source: "local" | "github" | "upload" | "manual"; lines?: number }>;
  meta?: MessageMeta;
}

export interface Project {
  id: string;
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

export interface TeamUsageInfo {
  available: boolean;
  team?: string;
  service?: string;
  month?: string;
  monthlyBudgetUsd?: number;
  usedUsd?: number;
  costUsd?: number;
  usedPercent?: number | null;
  requests?: number;
}

export interface LocalTokenStats {
  threadTokens: number;
  totalInput: number;
  totalOutput: number;
  totalTokens: number;
  totalRequests: number;
}

export interface KeyIdentity {
  team: string;
  service: string;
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

export interface DesktopBridge {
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
  getClientAliases: () => Promise<{ aliases: string[] }>;
  getClientUsage: () => Promise<TeamUsageInfo>;
}

declare global {
  interface Window {
    prismDesktop?: DesktopBridge;
    showDirectoryPicker?: (options?: {
      mode?: "read" | "readwrite";
    }) => Promise<FileSystemDirectoryHandle>;
  }
}
