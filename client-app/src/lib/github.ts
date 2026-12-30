import type {
  GitHubAuthStatus,
  GitHubConnection,
  GitHubRepoSummary,
  PrismReference,
  WorkspaceFileEntry,
} from "../types";
import { isDesktopRuntime } from "./gateway";
import { isIgnoredPath, MAX_FILE_READ_BYTES, sanitizeRefLabel } from "./workspace";

const GITHUB_API = "https://api.github.com";

export function parseRepoInput(input: string): { owner: string; repo: string } | null {
  const trimmed = input.trim().replace(/\/+$/, "");
  const urlMatch = /github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(trimmed);
  if (urlMatch) {
    return { owner: urlMatch[1], repo: urlMatch[2] };
  }
  const slugMatch = /^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)$/.exec(trimmed);
  if (slugMatch) {
    return { owner: slugMatch[1], repo: slugMatch[2].replace(/\.git$/, "") };
  }
  return null;
}

export async function getGitHubAuthStatus(): Promise<GitHubAuthStatus> {
  try {
    if (isDesktopRuntime() && window.prismDesktop) {
      return await window.prismDesktop.githubStatus();
    }
    const res = await fetch("/api/github/status");
    if (!res.ok) {
      return { connected: false, source: "none", oauthConfigured: false, localGhSupported: false };
    }
    return (await res.json()) as GitHubAuthStatus;
  } catch {
    return { connected: false, source: "none", oauthConfigured: false, localGhSupported: false };
  }
}

export async function listGitHubRepos(): Promise<GitHubRepoSummary[]> {
  if (isDesktopRuntime() && window.prismDesktop) {
    const res = await window.prismDesktop.githubListRepos();
    if (!res.ok) throw new Error(res.error || "저장소 목록을 불러오지 못했습니다.");
    return res.repos || [];
  }
  const res = await fetch("/api/github/repos");
  const data = (await res.json().catch(() => ({}))) as {
    repos?: GitHubRepoSummary[];
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || "저장소 목록을 불러오지 못했습니다.");
  }
  return data.repos || [];
}

export async function logoutGitHubOAuth(): Promise<void> {
  if (isDesktopRuntime()) return;
  await fetch("/api/github/oauth/logout", { method: "POST" }).catch(() => {});
}

export function openGitHubOAuthPopup(): Promise<boolean> {
  return new Promise((resolve) => {
    const width = 560;
    const height = 700;
    const left = window.screenX + Math.max(0, (window.outerWidth - width) / 2);
    const top = window.screenY + Math.max(0, (window.outerHeight - height) / 2);
    const popup = window.open(
      "/api/github/oauth/start",
      "prism-github-oauth",
      `width=${width},height=${height},left=${left},top=${top}`,
    );

    if (!popup) {
      window.location.href = "/api/github/oauth/start";
      resolve(false);
      return;
    }

    const done = (ok: boolean) => {
      window.removeEventListener("message", onMessage);
      window.clearInterval(pollTimer);
      resolve(ok);
    };

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.data && event.data.type === "prism-gh-oauth-done") {
        done(true);
      }
    };

    window.addEventListener("message", onMessage);
    const pollTimer = window.setInterval(() => {
      if (popup.closed) {
        done(false);
      }
    }, 500);
  });
}

async function githubFetchJson<T>(
  path: string,
  token?: string,
  useAutoAuth = true,
): Promise<T> {
  let status: number;
  let ok: boolean;
  let body: string;

  if (!token?.trim() && useAutoAuth) {
    if (isDesktopRuntime() && window.prismDesktop) {
      const res = await window.prismDesktop.githubProxy(path);
      status = res.status;
      ok = res.ok;
      body = res.body;
    } else {
      const res = await fetch(`/api/github/proxy?path=${encodeURIComponent(path)}`);
      status = res.status;
      ok = res.ok;
      body = await res.text();
    }
  } else {
    const url = `${GITHUB_API}${path}`;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token?.trim()) {
      headers.Authorization = `Bearer ${token.trim()}`;
    }

    if (isDesktopRuntime() && window.prismDesktop) {
      const res = await window.prismDesktop.requestJson({ url, method: "GET", headers });
      status = res.status;
      ok = res.ok;
      body = res.body;
    } else {
      const res = await fetch(url, { method: "GET", headers });
      status = res.status;
      ok = res.ok;
      body = await res.text();
    }
  }

  if (!ok) {
    let msg = `GitHub API 오류 (HTTP ${status})`;
    try {
      const parsed = JSON.parse(body) as { message?: string; error?: string };
      if (parsed.message || parsed.error) msg = parsed.message || parsed.error || msg;
    } catch {
      // ignore
    }
    if (status === 404) {
      throw new Error(
        "저장소나 브랜치를 찾을 수 없습니다. 비공개 저장소라면 GitHub 로그인(OAuth/gh) 또는 토큰(PAT)이 필요합니다.",
      );
    }
    if (status === 401 || status === 403) {
      throw new Error(`GitHub 인증 또는 API 한도 오류: ${msg}`);
    }
    throw new Error(msg);
  }

  return JSON.parse(body) as T;
}

export async function connectGitHubRepo(args: {
  repoInput: string;
  branch?: string;
  token?: string;
  authSource?: "oauth" | "gh" | "pat" | "public";
}): Promise<GitHubConnection> {
  const parsed = parseRepoInput(args.repoInput);
  if (!parsed) {
    throw new Error("저장소 형식은 'owner/repo' 또는 GitHub URL이어야 합니다. (예: five-kind-potatoes/prism)");
  }

  const useAutoAuth = !args.token?.trim();
  const repoMeta = await githubFetchJson<{
    default_branch: string;
    description: string | null;
    private: boolean;
  }>(`/repos/${parsed.owner}/${parsed.repo}`, args.token, useAutoAuth);

  const branch = args.branch?.trim() || repoMeta.default_branch || "main";

  const treeRes = await githubFetchJson<{
    tree: Array<{ path: string; type: string; size?: number; sha: string }>;
  }>(
    `/repos/${parsed.owner}/${parsed.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    args.token,
    useAutoAuth,
  );

  const files: WorkspaceFileEntry[] = (treeRes.tree || [])
    .filter((item) => item.type === "blob" && !isIgnoredPath(item.path))
    .slice(0, 600)
    .map((item) => ({
      path: item.path,
      name: item.path.split("/").at(-1) || item.path,
      size: item.size ?? 0,
      source: "github" as const,
      sha: item.sha,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));

  return {
    owner: parsed.owner,
    repo: parsed.repo,
    branch,
    token: args.token?.trim() || undefined,
    authSource: args.token?.trim() ? "pat" : args.authSource || "public",
    description: repoMeta.description || undefined,
    isPrivate: repoMeta.private,
    files,
    connectedAt: Date.now(),
  };
}

function decodeBase64Utf8(b64: string): string {
  const clean = b64.replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

export async function readGitHubFileAsReference(
  conn: GitHubConnection,
  entry: WorkspaceFileEntry,
): Promise<PrismReference> {
  const encodedPath = entry.path
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");

  const useAutoAuth = !conn.token?.trim();
  const res = await githubFetchJson<{
    content?: string;
    encoding?: string;
    size?: number;
  }>(
    `/repos/${conn.owner}/${conn.repo}/contents/${encodedPath}?ref=${encodeURIComponent(conn.branch)}`,
    conn.token,
    useAutoAuth,
  );

  if (!res.content || res.encoding !== "base64") {
    throw new Error(`파일 내용을 불러올 수 없습니다: ${entry.path}`);
  }

  let text = decodeBase64Utf8(res.content);
  if (text.length > MAX_FILE_READ_BYTES) {
    text = `${text.slice(0, MAX_FILE_READ_BYTES)}\n\n... (파일이 커서 앞부분만 첨부되었습니다)`;
  }

  return {
    id: sanitizeRefLabel(`gh:${conn.repo}/${entry.path}`, entry.name),
    version: sanitizeRefLabel(conn.branch, "main"),
    text,
    source: "github",
    path: entry.path,
    lines: text.split(/\r?\n/).length,
  };
}
