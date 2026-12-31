import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { handleAgentApi } from "./server/agentApi.mjs";
import { handleChatApi } from "./server/chatApi.mjs";
import { handleGitHubApi } from "./server/githubAuth.mjs";

const gatewayTarget = process.env.VITE_GATEWAY_TARGET || process.env.GATEWAY_URL || "http://127.0.0.1:8002";
const consoleTarget = process.env.CONSOLE_API_URL || "http://127.0.0.1:8001";
const prismModelAlias = process.env.PRISM_MODEL_ALIAS || "prism-fake";

function prismDevPlugin() {
  return {
    name: "prism-dev-bridge",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === "/api/client/config" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ modelAlias: prismModelAlias, consoleUrl: process.env.CONSOLE_URL || "http://localhost:3001" }));
          return;
        }
        handleAgentApi(req, res, {
          gatewayUrl: gatewayTarget,
          consoleUrl: consoleTarget,
          defaultAlias: prismModelAlias,
        })
          .then((agentDone) =>
            agentDone
              ? true
              : handleChatApi(req, res, { gatewayUrl: gatewayTarget, consoleUrl: consoleTarget }),
          )
          .then(async (isDone) => {
            if (isDone) return;
            if (!req.url?.startsWith("/api/github/")) next();
            else await handleGitHubApi(req, res, { enableLocalGh: true });
          })
          .catch((err) => {
            if (!res.headersSent) {
              res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ error: err instanceof Error ? err.message : "Server error" }));
            }
          });
      });
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [react(), prismDevPlugin()],
  server: {
    host: "127.0.0.1",
    port: 5173,
  },
  test: {
    environment: "node",
  },
});
