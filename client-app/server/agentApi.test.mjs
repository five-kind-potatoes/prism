import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { handleAgentApi, mcpToolsToOpenAI, selectOpenAITools } from "./agentApi.mjs";

test("mcpToolsToOpenAI는 MCP 도구를 OpenAI function 형식으로 변환한다", () => {
  const out = mcpToolsToOpenAI([
    {
      name: "ops__get_order",
      description: "[사내 CS] 주문 조회",
      inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
    },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].type, "function");
  assert.equal(out[0].function.name, "ops__get_order");
  assert.deepEqual(out[0].function.parameters.required, ["order_id"]);
});

test("handleAgentApi는 LLM과 MCP 게이트웨이에 같은 run_id를 전달하며 ReAct 루프를 완료한다", async () => {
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
      assert.ok(body.prism?.run_id);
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
    assert.equal(resp.status, 200);
    const sse = await resp.text();
    assert.match(sse, /event: tool_call/);
    assert.match(sse, /ops__get_order/);
    assert.match(sse, /event: tool_result/);
    assert.match(sse, /event: answer/);
    assert.match(sse, /배송 지연 중입니다/);
    assert.match(sse, /"llmCalls":2,"mcpCalls":1,"blockedCalls":0,"maskedCalls":1/);
    assert.equal(seenRunIds.size, 1);
  } finally {
    appServer.close();
    fakeGateway.close();
    fakeConsole.close();
  }
});

test("selectOpenAITools는 도구가 많을 때 관련 서버만 선별하고 나머지는 지연 로드 도구로 넘긴다", () => {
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
  assert.ok(names.includes("github__tool_0"));
  assert.ok(!names.includes("notion-remote__tool_0"));
  assert.ok(names.includes("prism__load_mcp_server"));
  assert.ok(res.deferredServers.includes("notion-remote"));
  // 설명 축약 확인
  assert.ok(res.tools[0].function.description.length <= 220);

  // GitHub + Notion 둘 다 언급하면 notion-remote를 우선 선택하고 중복 notion은 제외
  const both = selectOpenAITools(
    bigTools,
    [{ role: "user", content: "GitHub PR 정리해서 Notion 페이지에 써줘" }],
    new Set(),
  );
  const bothNames = both.tools.map((t) => t.function.name);
  assert.ok(bothNames.includes("github__tool_0"));
  assert.ok(bothNames.includes("notion-remote__tool_0"));
  assert.ok(!bothNames.includes("notion__tool_0"));
});
