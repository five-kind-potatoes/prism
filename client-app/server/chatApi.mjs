// 로그인 API와, 로그인한 사람의 요청만 gateway로 넘기는 일. 배포한 서버(index.mjs)와 개발 서버(vite.config.ts)가 함께 쓴다.
import fs from "node:fs";
import { Readable } from "node:stream";
import { fetchAliases } from "./aliases.cjs";
import { prismKeyFor, SERVICE_HEADER } from "./serviceKeys.cjs";
import {
  callMine,
  companyLogin,
  findEmployee,
  findUsage,
  isMine,
  login,
  loginMethods,
  LOGIN_REQUIRED,
  LOGIN_UNAVAILABLE,
  logout,
  refresh,
  sessionToken,
  withEmployee,
} from "./session.cjs";

const MAX_BODY_BYTES = 10_000;

function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(data));
}

async function readBody(req, limit = Infinity) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new SyntaxError("요청이 너무 깁니다");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** 다른 사이트가 로그인한 사람의 브라우저를 시켜 보낸 요청 */
const isOtherSite = (req) =>
  !["same-origin", "none", undefined].includes(req.headers["sec-fetch-site"]);

/**
 * 로그인, 별칭 목록, AI 요청을 처리한다. 다른 주소면 false를 돌려준다.
 * 주소는 "/health/../v1"처럼 돌려 쓴 것까지 정리한 뒤에 비교한다.
 */
export async function handleChatApi(req, res, { gatewayUrl, consoleUrl, aliasFor, setupFile }) {
  const { pathname, search } = new URL(req.url || "/", "http://localhost");
  if (pathname === "/health" || pathname.startsWith("/health/")) {
    await proxyToGateway(req, res, `${gatewayUrl}${pathname}${search}`);
    return true;
  }
  const isAi = pathname.startsWith("/v1/");
  // 회사 홈페이지의 링크와 회사 로그인이 여는 주소라, 다른 사이트에서 와도 받는다
  const step = pathname.match(/^\/api\/client\/company\/(start|callback)$/)?.[1];
  if (step && req.method === "GET") {
    await handleCompanyLogin(req, res, consoleUrl, step, search);
    return true;
  }
  const name = pathname.match(/^\/api\/client\/(login|logout|refresh|me|usage|aliases|methods|setup)$/)?.[1];
  const mine = pathname.match(/^\/api\/client\/((?:budget-requests|keys)(?:\/.*)?)$/)?.[1];
  const isGitHub = pathname.startsWith("/api/github/");
  if (!isAi && !name && !mine && !isGitHub) return false;

  // GitHub 로그인은 GitHub 사이트에서 돌아오므로 여기서 막지 않는다
  if (!isGitHub && isOtherSite(req)) {
    sendJson(res, 403, { error: { code: "forbidden", message: "다른 사이트에서 보낸 요청은 받지 않습니다." } });
    return true;
  }

  const token = sessionToken(req.headers.cookie);
  let employee;
  try {
    if (name === "login" || name === "logout" || name === "refresh") {
      if (req.method !== "POST") {
        sendJson(res, 405, { detail: "POST로 보내야 합니다" });
        return true;
      }
      const upstream =
        name === "login"
          ? await login(consoleUrl, JSON.parse(await readBody(req, MAX_BODY_BYTES)))
          : await (name === "logout" ? logout : refresh)(consoleUrl, token);
      const cookies = upstream.headers.getSetCookie();
      sendJson(
        res,
        upstream.status === 204 ? 200 : upstream.status,
        await upstream.json().catch(() => ({})),
        cookies.length > 0 ? { "Set-Cookie": cookies } : {},
      );
      return true;
    }
    if (name === "methods") {
      const upstream = await loginMethods(consoleUrl);
      sendJson(res, upstream.status, await upstream.json());
      return true;
    }
    if (mine) {
      const { method } = req;
      if (!isMine(method, mine)) {
        sendJson(res, 405, { detail: "쓸 수 없는 방법입니다" });
        return true;
      }
      const body = method === "POST" ? JSON.parse(await readBody(req, MAX_BODY_BYTES)) : undefined;
      const upstream = await callMine(consoleUrl, token, { method, path: mine, body });
      sendJson(res, upstream.status === 204 ? 200 : upstream.status, await upstream.json().catch(() => ({})));
      return true;
    }
    employee = await findEmployee(consoleUrl, token);
  } catch (err) {
    if (err instanceof SyntaxError || (err instanceof TypeError && !err.cause)) {
      sendJson(res, 422, { detail: "요청을 읽지 못했습니다" });
    } else {
      sendJson(res, 503, LOGIN_UNAVAILABLE);
    }
    return true;
  }
  if (!employee) {
    sendJson(res, 401, LOGIN_REQUIRED);
    return true;
  }
  if (isGitHub) return false; // 로그인만 확인하고 githubAuth.mjs에 맡긴다
  if (name === "me") {
    sendJson(res, 200, employee);
    return true;
  }
  if (name === "usage") {
    sendJson(res, 200, await findUsage(consoleUrl, token));
    return true;
  }
  if (name === "setup") {
    sendSetup(res, setupFile);
    return true;
  }
  if (name === "aliases") {
    sendJson(res, 200, await fetchAliases(gatewayUrl, prismKeyFor("general")));
    return true;
  }

  // 브라우저가 보낸 키와 쿠키는 넘기지 않고, 서버가 가진 서비스 키만 붙인다
  const service = req.headers[SERVICE_HEADER];
  const key = prismKeyFor(service);
  let body;
  if (req.method !== "GET" && req.method !== "HEAD") {
    try {
      body = withEmployee(await readBody(req), employee.employee_no);
    } catch {
      sendJson(res, 400, { error: { code: "invalid_request", message: "요청 본문이 JSON이 아닙니다." } });
      return true;
    }
    const alias = aliasFor?.(service);
    if (alias) body = JSON.stringify({ ...JSON.parse(body), model: alias });
  }
  await proxyToGateway(req, res, `${gatewayUrl}${pathname}${search}`, {
    body,
    authorization: key && `Bearer ${key}`,
  });
  return true;
}

/** Windows용 연결 프로그램. 이미지를 만들 때 함께 넣으므로 개발 서버에는 없다 */
function sendSetup(res, file) {
  if (!file || !fs.existsSync(file)) {
    sendJson(res, 404, { detail: "연결 프로그램이 없습니다" });
    return;
  }
  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Length": fs.statSync(file).size,
    "Content-Disposition": 'attachment; filename="prism-setup.exe"',
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-cache",
  });
  fs.createReadStream(file).pipe(res);
}

async function handleCompanyLogin(req, res, consoleUrl, step, search) {
  const headers = { "Cache-Control": "no-store", Location: "/?login_error=failed" };
  try {
    const upstream = await companyLogin(consoleUrl, step, search, req.headers.cookie);
    headers.Location = upstream.headers.get("location") || headers.Location;
    const cookies = upstream.headers.getSetCookie();
    if (cookies.length > 0) headers["Set-Cookie"] = cookies;
  } catch {
    // console-api가 답하지 않으면 로그인 화면에서 안내한다
  }
  res.writeHead(303, headers);
  res.end();
}

const NOT_FORWARDED = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "authorization",
  "x-api-key",
  "cookie",
  SERVICE_HEADER,
]);

async function proxyToGateway(req, res, targetUrl, { body, authorization } = {}) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (!value || NOT_FORWARDED.has(name)) continue;
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  if (authorization) headers.authorization = authorization;

  const controller = new AbortController();
  res.on("close", () => controller.abort());

  try {
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body,
      signal: controller.signal,
    });
    const outHeaders = {};
    upstream.headers.forEach((value, name) => {
      if (name !== "transfer-encoding" && name !== "connection") outHeaders[name] = value;
    });
    res.writeHead(upstream.status, outHeaders);
    if (!upstream.body) {
      res.end();
      return;
    }
    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on("error", () => res.end());
    nodeStream.pipe(res);
  } catch (err) {
    if (res.headersSent || res.destroyed) return;
    sendJson(res, 502, {
      error: {
        code: "gateway_unreachable",
        message: err instanceof Error ? err.message : "Gateway에 연결할 수 없습니다.",
      },
    });
  }
}
