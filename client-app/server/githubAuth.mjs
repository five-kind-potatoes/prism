import { execFile } from "node:child_process";
import crypto from "node:crypto";

const GITHUB_API = "https://api.github.com";
const SESSION_COOKIE = "prism_gh_session";

// In-memory session stores (never persisted to disk or sent to LLM)
const oauthSessions = new Map(); // sessionId -> { token, user, createdAt }
const pendingStates = new Map(); // state -> { createdAt, redirectOrigin }

function execGh(args) {
  return new Promise((resolve) => {
    execFile("gh", args, { timeout: 3500 }, (err, stdout) => {
      if (err) resolve(null);
      else resolve(stdout.trim() || null);
    });
  });
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

async function fetchGitHubUser(token) {
  const r = await fetch(`${GITHUB_API}/user`, {
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      Authorization: `Bearer ${token}`,
    },
  });
  if (!r.ok) return null;
  const u = await r.json();
  return {
    login: u.login,
    name: u.name || u.login,
    avatarUrl: u.avatar_url,
  };
}

let cachedGhToken = null;
let cachedGhCheckedAt = 0;

async function getLocalGhToken(enableLocalGh) {
  if (!enableLocalGh) return null;
  const now = Date.now();
  if (now - cachedGhCheckedAt < 30_000) {
    return cachedGhToken;
  }
  cachedGhCheckedAt = now;
  cachedGhToken = await execGh(["auth", "token"]);
  return cachedGhToken;
}

async function resolveActiveToken(req, enableLocalGh) {
  const cookies = parseCookies(req.headers.cookie);
  const sid = cookies[SESSION_COOKIE];
  if (sid && oauthSessions.has(sid)) {
    const sess = oauthSessions.get(sid);
    return { token: sess.token, source: "oauth", user: sess.user, sid };
  }

  const ghToken = await getLocalGhToken(enableLocalGh);
  if (ghToken) {
    return { token: ghToken, source: "gh", user: null, sid: null };
  }

  return { token: null, source: "none", user: null, sid: null };
}

function isOAuthConfigured() {
  return Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET);
}

function getRequestOrigin(req) {
  const proto = req.headers["x-forwarded-proto"] || "http";
  const host = req.headers["x-forwarded-host"] || req.headers.host || "127.0.0.1:5173";
  return `${proto}://${host}`;
}

/**
 * Handles /api/github/* endpoints for both Vite dev server and Node production server.
 * Returns true if the request was handled.
 */
export async function handleGitHubApi(req, res, options = {}) {
  const enableLocalGh = options.enableLocalGh !== false;
  const parsedUrl = new URL(req.url || "/", getRequestOrigin(req));
  const pathname = parsedUrl.pathname;

  if (!pathname.startsWith("/api/github/")) {
    return false;
  }

  // 1. Check current GitHub auth status (OAuth session or local gh CLI)
  if (pathname === "/api/github/status" && req.method === "GET") {
    const oauthConfigured = isOAuthConfigured();
    const active = await resolveActiveToken(req, enableLocalGh);
    if (!active.token) {
      sendJson(res, 200, {
        connected: false,
        source: "none",
        oauthConfigured,
        localGhSupported: enableLocalGh,
      });
      return true;
    }

    let user = active.user;
    if (!user) {
      user = await fetchGitHubUser(active.token);
      if (!user) {
        // Token might be expired or offline
        if (active.source === "gh") cachedGhToken = null;
        sendJson(res, 200, {
          connected: false,
          source: "none",
          oauthConfigured,
          localGhSupported: enableLocalGh,
        });
        return true;
      }
    }

    sendJson(res, 200, {
      connected: true,
      source: active.source,
      user,
      oauthConfigured,
      localGhSupported: enableLocalGh,
    });
    return true;
  }

  // 2. Start GitHub OAuth 2.0 Web Flow
  if (pathname === "/api/github/oauth/start" && req.method === "GET") {
    if (!isOAuthConfigured()) {
      sendJson(res, 501, {
        error: "GITHUB_CLIENT_ID와 GITHUB_CLIENT_SECRET 환경 변수가 설정되지 않았습니다.",
      });
      return true;
    }

    const origin = getRequestOrigin(req);
    const state = crypto.randomBytes(20).toString("hex");
    pendingStates.set(state, { createdAt: Date.now(), origin });

    // Prune stale states (> 10 minutes)
    const cutoff = Date.now() - 10 * 60_000;
    for (const [k, v] of pendingStates.entries()) {
      if (v.createdAt < cutoff) pendingStates.delete(k);
    }

    const redirectUri =
      process.env.GITHUB_REDIRECT_URI || `${origin}/api/github/oauth/callback`;
    const authUrl = new URL("https://github.com/login/oauth/authorize");
    authUrl.searchParams.set("client_id", process.env.GITHUB_CLIENT_ID);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", "repo read:user");
    authUrl.searchParams.set("state", state);

    res.writeHead(302, { Location: authUrl.toString() });
    res.end();
    return true;
  }

  // 3. GitHub OAuth 2.0 Callback
  if (pathname === "/api/github/oauth/callback" && req.method === "GET") {
    const code = parsedUrl.searchParams.get("code");
    const state = parsedUrl.searchParams.get("state");
    const pending = state ? pendingStates.get(state) : null;

    if (!code || !pending) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<h3>유효하지 않거나 만료된 GitHub OAuth 요청입니다. 창을 닫고 다시 시도해 주세요.</h3>");
      return true;
    }
    pendingStates.delete(state);

    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: process.env.GITHUB_CLIENT_ID,
        client_secret: process.env.GITHUB_CLIENT_SECRET,
        code,
      }),
    });

    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<h3>GitHub 토큰 발급 실패</h3><p>${tokenData.error_description || tokenData.error || ""}</p>`,
      );
      return true;
    }

    const user = await fetchGitHubUser(tokenData.access_token);
    const sid = crypto.randomBytes(24).toString("hex");
    oauthSessions.set(sid, {
      token: tokenData.access_token,
      user,
      createdAt: Date.now(),
    });

    const cookie = `${SESSION_COOKIE}=${encodeURIComponent(sid)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`;
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Set-Cookie": cookie,
    });
    res.end(`<!doctype html>
<html lang="ko">
<head><meta charset="utf-8"><title>GitHub 연결 완료</title></head>
<body style="font-family:sans-serif;padding:32px;text-align:center;">
  <h3>GitHub 계정이 연결되었습니다.</h3>
  <p>잠시 후 창이 자동으로 닫힙니다...</p>
  <script>
    if (window.opener) {
      window.opener.postMessage({ type: "prism-gh-oauth-done" }, window.location.origin);
      window.close();
    } else {
      window.location.href = "/";
    }
  </script>
</body>
</html>`);
    return true;
  }

  // 4. OAuth Logout
  if (pathname === "/api/github/oauth/logout" && req.method === "POST") {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE];
    if (sid) oauthSessions.delete(sid);
    sendJson(
      res,
      200,
      { ok: true },
      { "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` },
    );
    return true;
  }

  // 5. List user's accessible GitHub repositories (owner, collaborator, org member)
  if (pathname === "/api/github/repos" && req.method === "GET") {
    const active = await resolveActiveToken(req, enableLocalGh);
    if (!active.token) {
      sendJson(res, 401, { error: "GitHub 계정이 연결되어 있지 않습니다." });
      return true;
    }

    const r = await fetch(
      `${GITHUB_API}/user/repos?sort=updated&per_page=50&affiliation=owner,collaborator,organization_member`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          Authorization: `Bearer ${active.token}`,
        },
      },
    );
    const text = await r.text();
    if (!r.ok) {
      sendJson(res, r.status, { error: text });
      return true;
    }

    const repos = JSON.parse(text).map((repo) => ({
      fullName: repo.full_name,
      owner: repo.owner?.login || "",
      name: repo.name,
      defaultBranch: repo.default_branch || "main",
      description: repo.description || "",
      isPrivate: Boolean(repo.private),
      updatedAt: repo.updated_at,
    }));

    sendJson(res, 200, { repos, source: active.source });
    return true;
  }

  // 6. Authenticated proxy for GitHub repo metadata / tree / file contents
  if (pathname === "/api/github/proxy" && req.method === "GET") {
    const targetPath = parsedUrl.searchParams.get("path") || "";
    if (!targetPath.startsWith("/repos/") || targetPath.includes("..")) {
      sendJson(res, 400, { error: "허용되지 않은 GitHub API 경로입니다." });
      return true;
    }

    const active = await resolveActiveToken(req, enableLocalGh);
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (active.token) {
      headers.Authorization = `Bearer ${active.token}`;
    }

    const r = await fetch(`${GITHUB_API}${targetPath}`, { headers });
    const body = await r.text();
    res.writeHead(r.status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(body);
    return true;
  }

  sendJson(res, 404, { error: "Not found" });
  return true;
}
