import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleAgentApi } from "./agentApi.mjs";
import { handleChatApi } from "./chatApi.mjs";
import { handleGitHubApi } from "./githubAuth.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, "..", "dist");
const PORT = Number(process.env.PORT || 80);
const GATEWAY_TARGET = (process.env.GATEWAY_URL || "http://gateway:80").replace(/\/+$/, "");
const CONSOLE_TARGET = (process.env.CONSOLE_API_URL || "http://console-api:8000").replace(/\/+$/, "");
// 직원이 브라우저로 여는 콘솔 주소. 한도 신청 링크에 쓰고, 비어 있으면 링크를 보이지 않는다
const CONSOLE_URL = (process.env.CONSOLE_URL || "").replace(/\/+$/, "");
// 사내 챗봇이 화면에서 고른 별칭 대신 쓸 별칭. 비어 있으면 화면이 보낸 별칭을 쓴다
const CHATBOT_ALIAS = process.env.PRISM_CHATBOT_ALIAS;
// 범용 채팅은 화면에서 고른 별칭을, 보안·법무 챗봇은 chatbots.ts에 정한 고성능 별칭을 그대로 쓴다
const KEEPS_OWN_ALIAS = new Set(["general", "sec-policy"]);
const PRISM_MODEL_ALIAS = process.env.PRISM_MODEL_ALIAS || "prism-fake";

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
      res.end(JSON.stringify({ modelAlias: PRISM_MODEL_ALIAS, consoleUrl: CONSOLE_URL }));
      return;
    }

    const agentDone = await handleAgentApi(req, res, {
      gatewayUrl: GATEWAY_TARGET,
      consoleUrl: CONSOLE_TARGET,
      defaultAlias: PRISM_MODEL_ALIAS,
    });
    if (agentDone) return;

    const isDone = await handleChatApi(req, res, {
      gatewayUrl: GATEWAY_TARGET,
      consoleUrl: CONSOLE_TARGET,
      aliasFor: (service) => (KEEPS_OWN_ALIAS.has(service || "general") ? undefined : CHATBOT_ALIAS),
    });
    if (isDone) return;

    const handled = await handleGitHubApi(req, res, {
      enableLocalGh: process.env.ENABLE_LOCAL_GH === "true",
    });
    if (handled) return;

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
