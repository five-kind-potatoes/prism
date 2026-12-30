const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { execFile } = require("node:child_process");

// 설치 파일에서는 server 폴더가 이 파일 옆에 있다
const packagedServer = path.join(__dirname, "server");
const SERVER_DIR = fs.existsSync(packagedServer) ? packagedServer : path.join(__dirname, "..", "server");
const { prismKeyFor, SERVICE_HEADER } = require(path.join(SERVER_DIR, "serviceKeys.cjs"));
const session = require(path.join(SERVER_DIR, "session.cjs"));

// 로그인 값은 화면에 넘기지 않고 여기에만 둔다. 앱을 끄면 다시 로그인한다
let loginToken;

const activeStreams = new Map();
const GATEWAY_URL = (process.env.GATEWAY_URL || "http://127.0.0.1:8002").replace(/\/+$/, "");
const CONSOLE_API_URL = (process.env.CONSOLE_API_URL || "http://127.0.0.1:8001").replace(/\/+$/, "");
const PRISM_API_KEY = prismKeyFor("general");
const PRISM_MODEL_ALIAS = process.env.PRISM_MODEL_ALIAS || "prism-fake";
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "local-admin-token";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  "coverage",
  "release",
]);

const BINARY_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "ico", "pdf", "zip", "tar", "gz",
  "exe", "dll", "so", "dylib", "wasm", "mp3", "mp4", "woff", "woff2", "ttf", "db", "sqlite",
]);

const MAX_SCAN_FILES = 600;
const MAX_READ_BYTES = 60 * 1024;

function runCmd(cmd, args, cwd) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: 3500 }, (err, stdout) => {
      if (err) resolve(undefined);
      else resolve(stdout.trim() || undefined);
    });
  });
}

function runGit(cwd, args) {
  return runCmd("git", args, cwd);
}

let cachedGhToken = null;
let cachedGhCheckedAt = 0;

async function getDesktopGhToken() {
  const now = Date.now();
  if (now - cachedGhCheckedAt < 30_000) return cachedGhToken;
  cachedGhCheckedAt = now;
  cachedGhToken = (await runCmd("gh", ["auth", "token"])) || null;
  return cachedGhToken;
}

function scanDirSync(rootDir, currentDir, out) {
  if (out.length >= MAX_SCAN_FILES) return;
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_SCAN_FILES) break;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      scanDirSync(rootDir, fullPath, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).slice(1).toLowerCase();
      if (ext && BINARY_EXTS.has(ext)) continue;
      let size = 0;
      try {
        size = fs.statSync(fullPath).size;
      } catch {
        // ignore
      }
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, "/");
      out.push({ path: relPath, name: entry.name, size });
    }
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 900,
    minHeight: 620,
    title: "정글컴퍼니 AI",
    backgroundColor: "#17171a",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  const devUrl = process.env.PRISM_DEV_URL;
  if (devUrl) {
    win.loadURL(devUrl);
  } else {
    const packagedRenderer = path.join(__dirname, "renderer", "index.html");
    const localDist = path.join(__dirname, "..", "dist", "index.html");
    const target = fs.existsSync(packagedRenderer) ? packagedRenderer : localDist;
    win.loadFile(target);
  }
}

ipcMain.handle("prism:selectFolder", async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const res = await dialog.showOpenDialog(win, {
    properties: ["openDirectory"],
    title: "작업할 프로젝트 폴더 선택",
  });
  if (res.canceled || res.filePaths.length === 0) {
    return { canceled: true };
  }
  const rootPath = res.filePaths[0];
  const files = [];
  scanDirSync(rootPath, rootPath, files);
  const [branch, remoteUrl] = await Promise.all([
    runGit(rootPath, ["branch", "--show-current"]),
    runGit(rootPath, ["remote", "get-url", "origin"]),
  ]);
  return {
    canceled: false,
    name: path.basename(rootPath),
    rootPath,
    branch,
    remoteUrl,
    files,
  };
});

ipcMain.handle("prism:readWorkspaceFile", async (_event, { rootPath, relPath }) => {
  try {
    const resolvedRoot = path.resolve(rootPath);
    const target = path.resolve(resolvedRoot, relPath);
    if (!target.startsWith(resolvedRoot + path.sep) && target !== resolvedRoot) {
      return { ok: false, error: "허용되지 않은 파일 경로입니다." };
    }
    const stat = fs.statSync(target);
    const fd = fs.openSync(target, "r");
    try {
      const length = Math.min(stat.size, MAX_READ_BYTES);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, 0);
      let content = buffer.toString("utf8");
      if (stat.size > MAX_READ_BYTES) {
        content += "\n\n... (파일이 커서 앞부분 60KB만 첨부되었습니다)";
      }
      return { ok: true, content };
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "파일을 읽지 못했습니다." };
  }
});

ipcMain.handle("prism:githubStatus", async () => {
  const token = await getDesktopGhToken();
  if (!token) {
    return {
      connected: false,
      source: "none",
      oauthConfigured: false,
      localGhSupported: true,
    };
  }
  try {
    const res = await fetch("https://api.github.com/user", {
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) {
      cachedGhToken = null;
      return { connected: false, source: "none", oauthConfigured: false, localGhSupported: true };
    }
    const u = await res.json();
    return {
      connected: true,
      source: "gh",
      user: { login: u.login, name: u.name || u.login, avatarUrl: u.avatar_url },
      oauthConfigured: false,
      localGhSupported: true,
    };
  } catch {
    return { connected: false, source: "none", oauthConfigured: false, localGhSupported: true };
  }
});

ipcMain.handle("prism:githubListRepos", async () => {
  const token = await getDesktopGhToken();
  if (!token) return { ok: false, error: "PC에 로그인된 GitHub CLI(gh)를 찾지 못했습니다." };
  const res = await fetch(
    "https://api.github.com/user/repos?sort=updated&per_page=50&affiliation=owner,collaborator,organization_member",
    {
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        Authorization: `Bearer ${token}`,
      },
    },
  );
  const text = await res.text();
  if (!res.ok) return { ok: false, error: text };
  const repos = JSON.parse(text).map((repo) => ({
    fullName: repo.full_name,
    owner: repo.owner?.login || "",
    name: repo.name,
    defaultBranch: repo.default_branch || "main",
    description: repo.description || "",
    isPrivate: Boolean(repo.private),
    updatedAt: repo.updated_at,
  }));
  return { ok: true, repos, source: "gh" };
});

ipcMain.handle("prism:githubProxy", async (_event, { apiPath }) => {
  if (typeof apiPath !== "string" || !apiPath.startsWith("/repos/") || apiPath.includes("..")) {
    return { status: 400, ok: false, body: JSON.stringify({ message: "허용되지 않은 경로입니다." }) };
  }
  const token = await getDesktopGhToken();
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`https://api.github.com${apiPath}`, { headers });
  const body = await res.text();
  return { status: res.status, ok: res.ok, body };
});

ipcMain.handle("prism:login", async (_event, body) => {
  const res = await session.login(CONSOLE_API_URL, body);
  const data = await res.json().catch(() => null);
  if (!res.ok) return { ok: false, detail: data?.detail };
  loginToken = session.sessionToken(res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "));
  return { ok: true };
});

ipcMain.handle("prism:logout", async () => {
  const token = loginToken;
  loginToken = undefined;
  if (token) await session.logout(CONSOLE_API_URL, token).catch(() => {});
});

ipcMain.handle("prism:me", () => session.findEmployee(CONSOLE_API_URL, loginToken));

ipcMain.handle("prism:clientConfig", async () => {
  return { modelAlias: PRISM_MODEL_ALIAS };
});

ipcMain.handle("prism:clientAliases", async () => {
  if (!ADMIN_TOKEN) {
    return { aliases: [], status: "unreachable" };
  }
  try {
    const res = await fetch(`${CONSOLE_API_URL}/aliases`, {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return { aliases: [], status: "unreachable" };
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return { aliases: [], status: "empty" };
    let names = Array.from(
      new Set(
        rows
          .map((r) => (typeof r?.alias === "string" ? r.alias.trim() : ""))
          .filter(Boolean),
      ),
    );
    if (names.length === 0) return { aliases: [], status: "empty" };

    // Optional key-level allowed_aliases filtering
    if (PRISM_API_KEY) {
      try {
        const keyRes = await fetch(`${GATEWAY_URL}/v1/key`, {
          headers: { Authorization: `Bearer ${PRISM_API_KEY}` },
          signal: AbortSignal.timeout(2000),
        });
        if (keyRes.ok) {
          const keyInfo = await keyRes.json();
          const teamsRes = await fetch(`${CONSOLE_API_URL}/teams`, {
            headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
            signal: AbortSignal.timeout(2000),
          });
          if (teamsRes.ok) {
            const teams = await teamsRes.json();
            const matchedTeam = Array.isArray(teams)
              ? teams.find((t) => t?.name === keyInfo?.team)
              : null;
            if (matchedTeam) {
              const keysRes = await fetch(`${CONSOLE_API_URL}/teams/${matchedTeam.id}/keys`, {
                headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
                signal: AbortSignal.timeout(2000),
              });
              if (keysRes.ok) {
                const keys = await keysRes.json();
                const matchedKey = Array.isArray(keys)
                  ? keys.find((k) => k?.name === keyInfo?.service && k?.status === "사용 중") ||
                    keys.find((k) => k?.name === keyInfo?.service)
                  : null;
                if (matchedKey && Array.isArray(matchedKey.allowed_aliases)) {
                  const allowed = new Set(matchedKey.allowed_aliases);
                  names = names.filter((alias) => allowed.has(alias));
                }
              }
            }
          }
        }
      } catch {
        // Keep console aliases if optional key filtering fails
      }
    }

    return names.length > 0
      ? { aliases: names, status: "ok" }
      : { aliases: [], status: "empty" };
  } catch {
    return { aliases: [], status: "unreachable" };
  }
});

function withPrismKey(url, { [SERVICE_HEADER]: service, ...headers }) {
  const key = prismKeyFor(service);
  if (url.startsWith("/v1/") && key && !headers.Authorization) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

ipcMain.handle("prism:requestJson", async (_event, { url, method = "GET", headers = {} }) => {
  const resolved = url.startsWith("/") ? `${GATEWAY_URL}${url}` : url;
  const mergedHeaders = withPrismKey(url, headers);
  const res = await fetch(resolved, { method, headers: mergedHeaders });
  const body = await res.text();
  return {
    status: res.status,
    ok: res.ok,
    body,
  };
});

ipcMain.on("prism:startStream", async (event, { streamId, url, headers = {}, body }) => {
  const controller = new AbortController();
  activeStreams.set(streamId, controller);

  const send = (channel, payload) => {
    if (!event.sender.isDestroyed()) {
      event.sender.send(channel, payload);
    }
  };

  try {
    const resolved = url.startsWith("/") ? `${GATEWAY_URL}${url}` : url;
    const mergedHeaders = withPrismKey(url, headers);
    const employee = await session.findEmployee(CONSOLE_API_URL, loginToken);
    if (!employee) {
      send(`prism:stream:${streamId}:headers`, { status: 401, ok: false, contentType: "application/json" });
      send(`prism:stream:${streamId}:chunk`, JSON.stringify(session.LOGIN_REQUIRED));
      send(`prism:stream:${streamId}:end`, null);
      return;
    }
    const res = await fetch(resolved, {
      method: "POST",
      headers: mergedHeaders,
      body: session.withEmployee(body, employee.employee_no),
      signal: controller.signal,
    });

    send(`prism:stream:${streamId}:headers`, {
      status: res.status,
      ok: res.ok,
      contentType: res.headers.get("content-type") || "",
      requestId: res.headers.get("x-request-id") || undefined,
      ignoredParams: res.headers.get("x-prism-ignored-params") || undefined,
      retryAfter: res.headers.get("retry-after") || undefined,
    });

    if (!res.body) {
      const text = await res.text();
      if (text) send(`prism:stream:${streamId}:chunk`, text);
      send(`prism:stream:${streamId}:end`, null);
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      if (chunk) send(`prism:stream:${streamId}:chunk`, chunk);
    }
    const tail = decoder.decode();
    if (tail) send(`prism:stream:${streamId}:chunk`, tail);
    send(`prism:stream:${streamId}:end`, null);
  } catch (err) {
    if (err && err.name !== "AbortError") {
      send(
        `prism:stream:${streamId}:error`,
        err instanceof Error ? err.message : "Gateway 연결에 실패했습니다.",
      );
    }
  } finally {
    activeStreams.delete(streamId);
  }
});

ipcMain.on("prism:cancelStream", (_event, streamId) => {
  const controller = activeStreams.get(streamId);
  if (controller) {
    controller.abort();
    activeStreams.delete(streamId);
  }
});

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
