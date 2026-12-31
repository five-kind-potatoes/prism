import http from "node:http";
import { describe, expect, it } from "vitest";
import { handleAgentApi, mcpToolsToOpenAI, selectOpenAITools } from "./agentApi.mjs";

describe("MCP 에이전트 API", () => {
it("mcpToolsToOpenAI는 MCP 도구를 OpenAI function 형식으로 변환한다", () => {
  const out = mcpToolsToOpenAI([
    {
      name: "ops__get_order",
      description: "[사내 CS] 주문 조회",
      inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
    },
  ]);
  expect(out).toHaveLength(1);
  expect(out[0].type).toBe("function");
  expect(out[0].function.name).toBe("ops__get_order");
  expect(out[0].function.parameters.required).toEqual(["order_id"]);
});

it("handleAgentApi는 LLM과 MCP 게이트웨이에 같은 run_id를 전달하며 ReAct 루프를 완료한다", async () => {
  const seenRunIds = new Set();
  let llmTurn = 0;

  // 가짜 콘솔 API (세션 인증)
  const fakeConsole = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ employee_no: "emp-014", name: "김지훈", expires_in: 3600 }));
  });
  await new Promise((resolve) => fakeConsole.listen(0, "127.0.0.1", resolve));
  const consoleUrl = `http://127.0.0.1:${fakeConsole.address().port}`;

  // 가짜 Prism 게이트웨이 (/mcp + /v1/chat/completions)
  const fakeGateway = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (req.headers["x-prism-run-id"]) seenRunIds.add(req.headers["x-prism-run-id"]);

    if (req.url === "/mcp") {
      if (body.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "ops__get_order",
                  description: "주문 조회",
                  inputSchema: { type: "object", properties: { order_id: { type: "string" } } },
                },
              ],
            },
          }),
        );
        return;
      }
      if (body.method === "tools/call") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "X-Prism-MCP-Status": "ok",
          "X-Prism-MCP-Masked": `${encodeURIComponent("전화번호")}=1`,
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: "주문 ORD-1: 배송 지연, 연락처 [전화번호_1]" }],
            },
          }),
        );
        return;
      }
    }

    if (req.url === "/v1/chat/completions") {
      llmTurn += 1;
      expect(body.prism?.run_id).toBeTruthy();
      seenRunIds.add(body.prism.run_id);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (llmTurn === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "ops__get_order", arguments: JSON.stringify({ order_id: "ORD-1" }) },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 20 },
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "ORD-1 주문은 현재 배송 지연 중입니다." } }],
            usage: { prompt_tokens: 80, completion_tokens: 30 },
          }),
        );
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => fakeGateway.listen(0, "127.0.0.1", resolve));
  const gatewayUrl = `http://127.0.0.1:${fakeGateway.address().port}`;

  const appServer = http.createServer(async (req, res) => {
    const handled = await handleAgentApi(req, res, { gatewayUrl, consoleUrl, defaultAlias: "prism-auto" });
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => appServer.listen(0, "127.0.0.1", resolve));
  const appUrl = `http://127.0.0.1:${appServer.address().port}`;

  try {
    const resp = await fetch(`${appUrl}/api/client/agent/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: "prism_chat_session=test-session",
      },
      body: JSON.stringify({ prompt: "ORD-1 주문 상태 확인해줘", model: "prism-auto" }),
    });
    expect(resp.status).toBe(200);
    const sse = await resp.text();
    expect(sse).toMatch(/event: tool_call/);
    expect(sse).toMatch(/ops__get_order/);
    expect(sse).toMatch(/event: tool_result/);
    expect(sse).toMatch(/event: answer/);
    expect(sse).toMatch(/배송 지연 중입니다/);
    expect(sse).toMatch(/"llmCalls":2,"mcpCalls":1,"blockedCalls":0,"maskedCalls":1/);
    expect(seenRunIds.size).toBe(1);
  } finally {
    appServer.close();
    fakeGateway.close();
    fakeConsole.close();
  }
});

it("selectOpenAITools는 도구가 많을 때 관련 서버만 선별하고 나머지는 지연 로드 도구로 넘긴다", () => {
  const bigTools = [];
  for (let i = 0; i < 40; i++) {
    bigTools.push({
      name: `github__tool_${i}`,
      description: `GitHub tool ${i} ` + "x".repeat(300),
      inputSchema: {
        type: "object",
        title: "DropMe",
        properties: { q: { type: "string", description: "query ".repeat(40) } },
      },
    });
    bigTools.push({
      name: `notion-remote__tool_${i}`,
      description: `Notion remote tool ${i} ` + "y".repeat(300),
      inputSchema: {
        type: "object",
        properties: { page: { type: "string", description: "page ".repeat(40) } },
      },
    });
    bigTools.push({
      name: `notion__tool_${i}`,
      description: `Local notion tool ${i} ` + "z".repeat(300),
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
    });
  }

  const res = selectOpenAITools(
    bigTools,
    [{ role: "user", content: "내 GitHub 저장소 최근 PR 조회해줘" }],
    new Set(),
  );
  const names = res.tools.map((t) => t.function.name);
  expect(names).toContain("github__tool_0");
  expect(names).not.toContain("notion-remote__tool_0");
  expect(names).toContain("prism__load_mcp_server");
  expect(res.deferredServers).toContain("notion-remote");
  // 설명 축약 확인
  expect(res.tools[0].function.description.length).toBeLessThanOrEqual(220);

  // GitHub + Notion 둘 다 언급하면 notion-remote를 우선 선택하고 중복 notion은 제외
  const both = selectOpenAITools(
    bigTools,
    [{ role: "user", content: "GitHub PR 정리해서 Notion 페이지에 써줘" }],
    new Set(),
  );
  const bothNames = both.tools.map((t) => t.function.name);
  expect(bothNames).toContain("github__tool_0");
  expect(bothNames).toContain("notion-remote__tool_0");
  expect(bothNames).not.toContain("notion__tool_0");
});

it("OAuth 콜백 HTML은 에러 메시지의 스크립트 태그를 안전하게 이스케이프한다", async () => {
  const fakeConsole = http.createServer((req, res) => {
    if (req.url?.startsWith("/auth/me?")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ employee_no: "emp-014", name: "김지훈", expires_in: 3600 }));
      return;
    }
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ detail: "거부됨 (</script><script>alert(1)</script>)" }));
  });
  await new Promise((resolve) => fakeConsole.listen(0, "127.0.0.1", resolve));
  const consoleUrl = `http://127.0.0.1:${fakeConsole.address().port}`;

  const appServer = http.createServer(async (req, res) => {
    const handled = await handleAgentApi(req, res, { gatewayUrl: "http://127.0.0.1:1", consoleUrl, defaultAlias: "prism-auto" });
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => appServer.listen(0, "127.0.0.1", resolve));
  const appUrl = `http://127.0.0.1:${appServer.address().port}`;

  try {
    const resp = await fetch(`${appUrl}/api/client/mcp/oauth/callback?state=aaaaaaaa&error=xss`, {
      headers: { Cookie: "prism_chat_session=test-session" },
    });
    expect(resp.status).toBe(400);
    const html = await resp.text();
    expect(html).not.toContain("</script><script>");
    expect(html).toContain("\\u003c/script\\u003e");
  } finally {
    appServer.close();
    fakeConsole.close();
  }
});
});
