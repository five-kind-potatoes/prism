import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fetchServerAliases } from "./server/clientUsage.mjs";
import { handleGitHubApi } from "./server/githubAuth.mjs";
import { prismKeyFor, SERVICE_HEADER } from "./server/serviceKeys.cjs";

const gatewayTarget = process.env.VITE_GATEWAY_TARGET || process.env.GATEWAY_URL || "http://127.0.0.1:8002";
const consoleTarget = process.env.CONSOLE_API_URL || "http://127.0.0.1:8001";
const prismModelAlias = process.env.PRISM_MODEL_ALIAS || "prism-fake";
const adminToken = process.env.ADMIN_TOKEN || "local-admin-token";

function prismDevPlugin() {
  return {
    name: "prism-dev-bridge",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === "/api/client/config" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ modelAlias: prismModelAlias }));
          return;
        }
        if (req.url === "/api/client/aliases" && req.method === "GET") {
          fetchServerAliases({
            consoleUrl: consoleTarget,
            gatewayUrl: gatewayTarget,
            prismApiKey: prismKeyFor("general"),
            adminToken,
          })
            .then((data) => {
              res.writeHead(200, {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store",
              });
              res.end(JSON.stringify(data));
            })
            .catch(() => {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ aliases: [], status: "unreachable" }));
            });
          return;
        }
        if (!req.url?.startsWith("/api/github/")) {
          next();
          return;
        }
        handleGitHubApi(req, res, { enableLocalGh: true }).catch((err) => {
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
    proxy: {
      "/v1": {
        target: gatewayTarget,
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyReq", (proxyReq) => {
            const key = prismKeyFor(proxyReq.getHeader(SERVICE_HEADER));
            proxyReq.removeHeader(SERVICE_HEADER);
            if (key && !proxyReq.getHeader("authorization")) {
              proxyReq.setHeader("Authorization", `Bearer ${key}`);
            }
          });
        },
      },
      "/health": {
        target: gatewayTarget,
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: "node",
  },
});
