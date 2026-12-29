import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { fetchServerAliases } from "./clientUsage.mjs";
import { handleGitHubApi } from "./githubAuth.mjs";
import { prismKeyFor, SERVICE_HEADER } from "./serviceKeys.cjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, "..", "dist");
const PORT = Number(process.env.PORT || 80);
const GATEWAY_TARGET = (process.env.GATEWAY_URL || "http://gateway:80").replace(/\/+$/, "");
const CONSOLE_TARGET = (process.env.CONSOLE_API_URL || "http://console-api:8000").replace(/\/+$/, "");
// 사내 챗봇이 화면에서 고른 별칭 대신 쓸 별칭. 비어 있으면 화면이 보낸 별칭을 쓴다
const CHATBOT_ALIAS = process.env.PRISM_CHATBOT_ALIAS;
// 범용 채팅은 화면에서 고른 별칭을, 보안·법무 챗봇은 chatbots.ts에 정한 고성능 별칭을 그대로 쓴다
const KEEPS_OWN_ALIAS = new Set(["general", "sec-policy"]);
const PRISM_MODEL_ALIAS = process.env.PRISM_MODEL_ALIAS || "prism-fake";
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "local-admin-token";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

async function proxyToGateway(req, res) {
  const targetUrl = `${GATEWAY_TARGET}${req.url}`;
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!v) continue;
    const lower = k.toLowerCase();
    if (lower === "host" || lower === "connection" || lower === "content-length" || lower === SERVICE_HEADER) continue;
    headers[k] = Array.isArray(v) ? v.join(", ") : v;
  }
  const key = prismKeyFor(req.headers[SERVICE_HEADER]);
  if (key && !headers.authorization && !headers.Authorization) {
    headers.Authorization = `Bearer ${key}`;
  }

  const chunks = [];
  if (req.method !== "GET" && req.method !== "HEAD") {
    for await (const chunk of req) chunks.push(chunk);
  }
  let body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
  const service = req.headers[SERVICE_HEADER] || "general";
  const alias = KEEPS_OWN_ALIAS.has(service) ? undefined : CHATBOT_ALIAS;
  if (alias && body) body = JSON.stringify({ ...JSON.parse(body.toString("utf8")), model: alias });

  const controller = new AbortController();
  req.on("close", () => controller.abort());

  try {
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body,
      signal: controller.signal,
    });

    const outHeaders = {};
    upstream.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (lower === "transfer-encoding" || lower === "connection") return;
      outHeaders[key] = val;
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
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          error: {
            code: "gateway_unreachable",
            message: err instanceof Error ? err.message : "Gateway에 연결할 수 없습니다.",
          },
        }),
      );
    }
  }
}

function serveStatic(req, res) {
  const urlPath = (req.url || "/").split("?")[0];
  const safePath = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, "");
  let filePath = path.join(DIST_DIR, safePath === "/" ? "index.html" : safePath);

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, "index.html");
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = req.url || "/";
    if (url === "/api/client/config" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ modelAlias: PRISM_MODEL_ALIAS }));
      return;
    }

    if (url === "/api/client/aliases" && req.method === "GET") {
      const data = await fetchServerAliases({
        consoleUrl: CONSOLE_TARGET,
        gatewayUrl: GATEWAY_TARGET,
        prismApiKey: prismKeyFor("general"),
        adminToken: ADMIN_TOKEN,
      });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(data));
      return;
    }

    const handled = await handleGitHubApi(req, res, {
      enableLocalGh: process.env.ENABLE_LOCAL_GH === "true",
    });
    if (handled) return;

    if (url.startsWith("/v1/") || url.startsWith("/health")) {
      await proxyToGateway(req, res);
      return;
    }

    serveStatic(req, res);
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : "Internal error" }));
    }
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`prism-client-app server listening on :${PORT} -> gateway ${GATEWAY_TARGET}`);
});
