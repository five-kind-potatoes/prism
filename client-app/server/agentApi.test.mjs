import http from "node:http";
import { describe, expect, it } from "vitest";
import {
  buildToolCatalogPrompt,
  canonicalizeArgs,
  handleAgentApi,
  isEmptyMcpResult,
  mcpToolsToOpenAI,
  searchMcpTools,
  selectOpenAITools,
} from "./agentApi.mjs";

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

it("selectOpenAITools는 소형 서버만 즉시 노출하고 대형 서버는 목차+온디맨드 도구로 지연 로드한다", () => {
  const bigTools = [
    {
      name: "ops__get_order",
      description: "사내 주문 조회",
      inputSchema: { type: "object", properties: { order_id: { type: "string" } } },
    },
  ];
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
  }

  const catalog = buildToolCatalogPrompt(bigTools);
  expect(catalog).toContain("ops (1개, 바로 사용 가능)");
  expect(catalog).toContain("github (40개, 필요시 활성화)");
  expect(catalog).toContain("notion-remote (40개, 필요시 활성화)");

  const initial = selectOpenAITools(bigTools, new Set());
  const names = initial.tools.map((t) => t.function.name);
  expect(names).toContain("ops__get_order");
  expect(names).not.toContain("github__tool_0");
  expect(names).not.toContain("notion-remote__tool_0");
  expect(names).toContain("prism__use_tools");
  expect(names).toContain("prism__search_tools");
  expect(initial.deferredCount).toBe(80);

  // 딱 필요한 2개 도구만 활성화하면 80개 전체 대신 2개만 추가 노출된다
  const activated = selectOpenAITools(bigTools, new Set(["github__tool_3", "notion-remote__tool_7"]));
  const actNames = activated.tools.map((t) => t.function.name);
  expect(actNames).toContain("github__tool_3");
  expect(actNames).toContain("notion-remote__tool_7");
  expect(actNames).not.toContain("github__tool_0");
  expect(activated.tools.find((t) => t.function.name === "github__tool_3").function.description.length).toBeLessThanOrEqual(220);

  // 검색 유틸리티 확인
  const hits = searchMcpTools(bigTools, "tool_7", "notion-remote");
  expect(hits[0].name).toBe("notion-remote__tool_7");

  // 빈 결과 판별 및 인자 정규화 확인
  expect(isEmptyMcpResult("[]")).toBe(true);
  expect(isEmptyMcpResult('{"items":[],"total_count":0}')).toBe(true);
  expect(isEmptyMcpResult('[{"id":1}]')).toBe(false);
  expect(canonicalizeArgs({ b: 2, a: 1 })).toBe(canonicalizeArgs({ a: 1, b: 2 }));
});

it("중복 도구 호출은 캐시로 차단하고 빈 결과에는 재조회 방지 힌트를 붙인다", async () => {
  let upstreamToolCalls = 0;
  let llmTurn = 0;
  const seenToolMessages = [];

  const fakeConsole = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ employee_no: "emp-014", name: "김지훈", expires_in: 3600 }));
  });
  await new Promise((resolve) => fakeConsole.listen(0, "127.0.0.1", resolve));
  const consoleUrl = `http://127.0.0.1:${fakeConsole.address().port}`;

  const fakeGateway = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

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
                  name: "github__list_pull_requests",
                  description: "PR 목록 조회",
                  inputSchema: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" } } },
                },
              ],
            },
          }),
        );
        return;
      }
      if (body.method === "tools/call") {
        upstreamToolCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json", "X-Prism-MCP-Status": "ok" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "[]" }] } }));
        return;
      }
    }

    if (req.url === "/v1/chat/completions") {
      llmTurn += 1;
      for (const m of body.messages) {
        if (m.role === "tool") seenToolMessages.push(m.content);
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      if (llmTurn <= 2) {
        // 1턴과 2턴에 키 순서만 다른 동일 인자로 중복 호출 시도
        const args = llmTurn === 1 ? { owner: "org", repo: "prism" } : { repo: "prism", owner: "org" };
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: `call_${llmTurn}`,
                      type: "function",
                      function: { name: "github__list_pull_requests", arguments: JSON.stringify(args) },
                    },
                  ],
                },
              },
            ],
          }),
        );
      } else {
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "열린 PR이 0건입니다." } }] }));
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
      headers: { "Content-Type": "application/json", Cookie: "prism_chat_session=test-session" },
      body: JSON.stringify({ prompt: "PR 확인해줘" }),
    });
    expect(resp.status).toBe(200);
    const sse = await resp.text();
    expect(upstreamToolCalls).toBe(1);
    expect(sse).toContain('"cached":true');
    expect(seenToolMessages.some((t) => t.includes("0건입니다"))).toBe(true);
    expect(seenToolMessages.some((t) => t.includes("중복 호출 방지"))).toBe(true);
  } finally {
    appServer.close();
    fakeGateway.close();
    fakeConsole.close();
  }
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
