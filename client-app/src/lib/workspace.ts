import type { LocalWorkspaceState, PrismReference, WorkspaceFileEntry } from "../types";
import { isDesktopRuntime } from "./gateway";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".idea",
  ".vscode",
  "target",
  "coverage",
  "release",
  ".turbo",
  ".cache",
]);

const BINARY_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "svgz",
  "pdf", "zip", "tar", "gz", "7z", "rar",
  "exe", "dll", "so", "dylib", "wasm", "bin",
  "mp3", "mp4", "wav", "mov", "avi", "mkv",
  "woff", "woff2", "ttf", "otf", "eot",
  "lockb", "db", "sqlite", "sqlite3",
]);

export const MAX_FILE_READ_BYTES = 60 * 1024; // 60KB per attached context file
const MAX_SCAN_FILES = 600;

export function isIgnoredPath(relPath: string): boolean {
  const segments = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  for (const seg of segments) {
    if (IGNORED_DIRS.has(seg)) return true;
  }
  const fileName = segments.at(-1) || "";
  const dot = fileName.lastIndexOf(".");
  if (dot > 0) {
    const ext = fileName.slice(dot + 1).toLowerCase();
    if (BINARY_EXTS.has(ext)) return true;
  }
  return false;
}

export function sanitizeRefLabel(value: string, fallback = "doc"): string {
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!cleaned) return fallback;
  return Array.from(cleaned).slice(0, 100).join("");
}

export function parseGitHead(headContent: string): string | undefined {
  const trimmed = headContent.trim();
  const match = /^ref:\s*refs\/heads\/(.+)$/.exec(trimmed);
  if (match) return match[1].trim();
  if (/^[0-9a-f]{7,40}$/i.test(trimmed)) return trimmed.slice(0, 7);
  return undefined;
}

export function parseGitHubRemote(remoteUrl: string): { owner: string; repo: string } | null {
  const trimmed = remoteUrl.trim();
  const httpsMatch = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(trimmed);
  if (!httpsMatch) return null;
  return { owner: httpsMatch[1], repo: httpsMatch[2] };
}

export function canUseNativeDirectoryPicker(): boolean {
  return isDesktopRuntime() || (typeof window !== "undefined" && typeof window.showDirectoryPicker === "function");
}

async function scanDirectoryHandle(
  dirHandle: FileSystemDirectoryHandle,
  prefix: string,
  out: WorkspaceFileEntry[],
): Promise<void> {
  if (out.length >= MAX_SCAN_FILES) return;
  const entries = (
    dirHandle as unknown as {
      entries: () => AsyncIterable<[string, FileSystemHandle]>;
    }
  ).entries();

  for await (const [name, handle] of entries) {
    if (out.length >= MAX_SCAN_FILES) break;
    const relPath = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === "directory") {
      if (IGNORED_DIRS.has(name)) continue;
      await scanDirectoryHandle(handle as FileSystemDirectoryHandle, relPath, out);
    } else if (handle.kind === "file") {
      if (isIgnoredPath(relPath)) continue;
      const fileHandle = handle as FileSystemFileHandle;
      let size = 0;
      try {
        const f = await fileHandle.getFile();
        size = f.size;
      } catch {
        // ignore unreadable metadata
      }
      out.push({
        path: relPath,
        name,
        size,
        source: "local",
        fileHandle,
      });
    }
  }
}

async function detectBrowserGitInfo(
  dirHandle: FileSystemDirectoryHandle,
): Promise<{ branch?: string; remoteUrl?: string }> {
  try {
    const gitDir = await dirHandle.getDirectoryHandle(".git");
    let branch: string | undefined;
    let remoteUrl: string | undefined;

    try {
      const headHandle = await gitDir.getFileHandle("HEAD");
      const headText = await (await headHandle.getFile()).text();
      branch = parseGitHead(headText);
    } catch {
      // no HEAD
    }

    try {
      const cfgHandle = await gitDir.getFileHandle("config");
      const cfgText = await (await cfgHandle.getFile()).text();
      const urlMatch = /url\s*=\s*(.+)/i.exec(cfgText);
      if (urlMatch) remoteUrl = urlMatch[1].trim();
    } catch {
      // no config
    }

    return { branch, remoteUrl };
  } catch {
    return {};
  }
}

export async function pickLocalWorkspace(): Promise<LocalWorkspaceState | null> {
  if (isDesktopRuntime() && window.prismDesktop) {
    const result = await window.prismDesktop.selectFolder();
    if (result.canceled || !result.rootPath || !result.name) return null;
    const files: WorkspaceFileEntry[] = (result.files || []).map((f) => ({
      path: f.path,
      name: f.name,
      size: f.size,
      source: "local",
    }));
    files.sort((a, b) => a.path.localeCompare(b.path));
    return {
      name: result.name,
      rootPath: result.rootPath,
      branch: result.branch,
      remoteUrl: result.remoteUrl,
      files,
      loadedAt: Date.now(),
    };
  }

  if (typeof window !== "undefined" && typeof window.showDirectoryPicker === "function") {
    const dirHandle = await window.showDirectoryPicker({ mode: "read" });
    const files: WorkspaceFileEntry[] = [];
    await scanDirectoryHandle(dirHandle, "", files);
    files.sort((a, b) => a.path.localeCompare(b.path));
    const gitInfo = await detectBrowserGitInfo(dirHandle);
    return {
      name: dirHandle.name,
      branch: gitInfo.branch,
      remoteUrl: gitInfo.remoteUrl,
      files,
      loadedAt: Date.now(),
    };
  }

  return null;
}

export function buildWorkspaceFromFileList(fileList: FileList): LocalWorkspaceState | null {
  if (!fileList || fileList.length === 0) return null;
  const files: WorkspaceFileEntry[] = [];
  let rootName = "workspace";

  for (const file of Array.from(fileList)) {
    if (files.length >= MAX_SCAN_FILES) break;
    const rawRel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const parts = rawRel.replace(/\\/g, "/").split("/").filter(Boolean);
    if (parts.length > 1) {
      rootName = parts[0];
    }
    const relPath = parts.length > 1 ? parts.slice(1).join("/") : parts[0];
    if (!relPath || isIgnoredPath(relPath)) continue;
    files.push({
      path: relPath,
      name: file.name,
      size: file.size,
      source: "local",
      browserFile: file,
    });
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    name: rootName,
    files,
    loadedAt: Date.now(),
  };
}

export async function readLocalFileAsReference(
  workspace: LocalWorkspaceState,
  entry: WorkspaceFileEntry,
): Promise<PrismReference> {
  let content = "";

  if (isDesktopRuntime() && window.prismDesktop && workspace.rootPath) {
    const res = await window.prismDesktop.readWorkspaceFile({
      rootPath: workspace.rootPath,
      relPath: entry.path,
    });
    if (!res.ok || res.content == null) {
      throw new Error(res.error || `파일을 읽을 수 없습니다: ${entry.path}`);
    }
    content = res.content;
  } else if (entry.fileHandle) {
    const file = await entry.fileHandle.getFile();
    content = await file.slice(0, MAX_FILE_READ_BYTES).text();
    if (file.size > MAX_FILE_READ_BYTES) {
      content += "\n\n... (파일이 커서 앞부분 60KB만 첨부되었습니다)";
    }
  } else if (entry.browserFile) {
    content = await entry.browserFile.slice(0, MAX_FILE_READ_BYTES).text();
    if (entry.browserFile.size > MAX_FILE_READ_BYTES) {
      content += "\n\n... (파일이 커서 앞부분 60KB만 첨부되었습니다)";
    }
  } else {
    throw new Error(`파일 핸들을 찾을 수 없습니다: ${entry.path}`);
  }

  const lines = content.split(/\r?\n/).length;
  return {
    id: sanitizeRefLabel(entry.path, entry.name),
    version: sanitizeRefLabel(workspace.branch || "local", "local"),
    text: content,
    source: "local",
    path: entry.path,
    lines,
  };
}

export async function readUploadedFileAsReference(file: File): Promise<PrismReference> {
  const slice = file.slice(0, MAX_FILE_READ_BYTES);
  let text = await slice.text();
  if (file.size > MAX_FILE_READ_BYTES) {
    text += "\n\n... (파일이 커서 앞부분 60KB만 첨부되었습니다)";
  }
  return {
    id: sanitizeRefLabel(file.name, "uploaded-doc"),
    version: "upload",
    text,
    source: "upload",
    path: file.name,
    lines: text.split(/\r?\n/).length,
  };
}

/**
 * 첨부된 코드 파일과 참고 자료를 LLM이 실제로 읽을 수 있도록 메시지에 구조화해 붙인다.
 */
export function formatPromptWithContext(
  userPrompt: string,
  references: PrismReference[],
  workspaceTree?: string,
): string {
  const sections: string[] = [];
  if (workspaceTree) {
    sections.push(`--- [현재 작업 폴더 구조] ---\n${workspaceTree}`);
  }
  for (const ref of references) {
    const meta = [ref.source ? `source=${ref.source}` : "", ref.version ? `version=${ref.version}` : ""]
      .filter(Boolean)
      .join(" ");
    sections.push(`--- [참고: ${ref.id}${meta ? ` (${meta})` : ""}] ---\n${ref.text}`);
  }
  if (sections.length === 0) return userPrompt;
  return `${sections.join("\n\n")}\n\n--- [사용자 요청] ---\n${userPrompt}`;
}

export function buildWorkspaceTreeSummary(
  workspaceName: string,
  branch: string | undefined,
  files: WorkspaceFileEntry[],
  maxFiles = 180,
): string {
  const header = `폴더: ${workspaceName}${branch ? ` (브랜치: ${branch})` : ""} · 총 ${files.length}개 파일`;
  const listed = files.slice(0, maxFiles).map((f) => `- ${f.path}`);
  if (files.length > maxFiles) {
    listed.push(`... 외 ${files.length - maxFiles}개 파일`);
  }
  return [header, ...listed].join("\n");
}

const OVERVIEW_FILENAMES = new Set([
  "readme.md",
  "package.json",
  "go.mod",
  "pyproject.toml",
  "compose.yml",
  "docker-compose.yml",
]);

/**
 * 질문 텍스트에 언급된 파일명/경로를 작업 폴더에서 자동으로 찾아낸다.
 * 언급된 파일이 없으면 README/설정 파일 등 개요 파일(최대 2개)을 선택한다.
 */
export function findMatchingWorkspaceFiles(
  prompt: string,
  files: WorkspaceFileEntry[],
  maxMatches = 4,
): WorkspaceFileEntry[] {
  const lowerPrompt = prompt.toLowerCase();
  const matched: WorkspaceFileEntry[] = [];
  const seen = new Set<string>();

  // 1. Exact relative path mention or basename mention (for filenames with extension / >= 4 chars)
  for (const file of files) {
    if (matched.length >= maxMatches) break;
    const lowerPath = file.path.toLowerCase();
    const lowerName = file.name.toLowerCase();
    const hasPathMatch = lowerPath.length >= 4 && lowerPrompt.includes(lowerPath);
    const hasNameMatch =
      lowerName.includes(".") && lowerName.length >= 4 && lowerPrompt.includes(lowerName);

    if ((hasPathMatch || hasNameMatch) && !seen.has(file.path)) {
      seen.add(file.path);
      matched.push(file);
    }
  }

  if (matched.length > 0) return matched;

  // 2. No explicit file mentioned: pick up to 2 root overview files so the AI understands the folder
  const overview = files
    .filter((f) => !f.path.includes("/") && OVERVIEW_FILENAMES.has(f.name.toLowerCase()))
    .slice(0, 2);

  return overview;
}
