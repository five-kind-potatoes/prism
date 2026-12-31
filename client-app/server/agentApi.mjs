// 사내 업무·체험용 MCP 에이전트 백엔드 (ReAct 루프 + SSE 실시간 진행 상황 전송)
// 모든 LLM 호출(/v1/chat/completions)과 MCP 도구 호출(/mcp)에 같은 run_id를 붙여 Prism 콘솔에서 한 작업으로 추적할 수 있게 한다.
import crypto from "node:crypto";
import { prismKeyFor } from "./serviceKeys.cjs";
import { COOKIE, findEmployee, LOGIN_REQUIRED, LOGIN_UNAVAILABLE, sessionToken } from "./session.cjs";

const MAX_BODY_BYTES = 2_000_000;
const DEFAULT_MAX_STEPS = 8;
const MAX_INLINE_SCHEMA_BYTES = 28_000;
const MAX_TOOL_RESULT_CHARS = 16_000;
const LOAD_SERVER_TOOL = "prism__load_mcp_server";

const SERVER_KEYWORDS = {
  github: ["github", "깃허브", "깃헙", "저장소", "레포", "pull request", "pr ", " pr", "커밋", "브랜치", "actions"],
  notion: ["notion", "노션", "위키", "wiki", "회의록"],
  "notion-remote": ["notion", "노션", "위키", "wiki", "회의록"],
  slack: ["slack", "슬랙", "채널", "슬랙 메시지"],
  linear: ["linear", "리니어"],
  figma: ["figma", "피그마", "시안", "와이어프레임"],
  supabase: ["supabase", "수파베이스"],
  vercel: ["vercel", "버셀"],
  sentry: ["sentry", "센트리", "스택트레이스"],
  atlassian: ["atlassian", "아틀라시안", "jira", "지라", "confluence", "컨플루언스"],
  aws: ["aws", "amazon ecs", "amazon s3", "ec2", "lambda", "eks", "rds"],
  cloudflare: ["cloudflare", "클라우드플레어", "workers", "wrangler"],
  context7: ["context7", "공식 문서", "fastapi", "라이브러리 문서"],
  ops: ["주문", "환불", "고객 문의", "고객 메일", "cs ", "ord-"],
};

const SYSTEM_PROMPT = [
  "당신은 Prism MCP 게이트웨이 뒤에 연결된 사내 업무 에이전트입니다.",
  "주어진 MCP 도구만 사용해 사실을 확인하고 작업을 처리하세요.",
  "필요한 서비스의 도구가 아직 로드되지 않았다면 prism__load_mcp_server 도구를 호출해 해당 서버의 도구를 불러온 뒤 작업을 계속하세요.",
  "도구 조회 결과가 비어 있거나([]) 이미 필요한 사실을 확인했다면 같은 종류의 도구를 반복 호출하지 말고 즉시 답변하세요.",
  "개인정보가 [전화번호_1], [이메일_1]처럼 마스킹되어 돌아오면 원문을 추측하지 말고 마스킹된 표기를 그대로 유지하세요.",
  "보안 정책이나 권한 때문에 도구 호출이 차단되면, 억지로 우회하지 말고 어떤 도구가 왜 차단되었는지 사용자에게 명확히 안내하세요.",
  "답변은 한국어로 간결하고 정확하게 작성하세요.",
].join("\n");

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function sendSSE(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function readBody(req, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("요청이 너무 깁니다");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const isOtherSite = (req) =>
  !["same-origin", "none", undefined].includes(req.headers["sec-fetch-site"]);

/** MCP JSON-RPC 호출 헬퍼 (Prism /mcp 게이트웨이 전용) */
async function callPrismMcp(gatewayUrl, apiKey, payload, extraHeaders = {}, signal) {
  const resp = await fetch(`${gatewayUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...payload }),
    signal,
  });
  const text = await resp.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return {
    ok: resp.ok,
    status: resp.status,
    headers: resp.headers,
    json,
    raw: text,
  };
}

function trimDesc(text, maxLen) {
  if (typeof text !== "string") return "";
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function compactSchema(schema, depth = 0) {
  if (!schema || typeof schema !== "object") return { type: "object", properties: {} };
  if (Array.isArray(schema)) return schema.map((item) => compactSchema(item, depth + 1));
  if (depth > 5) return { type: schema.type || "object" };

  const out = {};
  if (schema.type !== undefined) out.type = schema.type;
  if (schema.description) out.description = trimDesc(schema.description, depth === 0 ? 180 : 100);
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (Array.isArray(schema.required) && schema.required.length > 0) out.required = schema.required;
  if (schema.$ref) out.$ref = schema.$ref;
  if (schema.items && typeof schema.items === "object") {
    out.items = compactSchema(schema.items, depth + 1);
  }
  if (schema.properties && typeof schema.properties === "object") {
    const props = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      props[k] = compactSchema(v, depth + 1);
    }
    out.properties = props;
  }
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(schema[key])) {
      out[key] = schema[key].slice(0, 4).map((branch) => compactSchema(branch, depth + 1));
    }
  }
  for (const key of ["$defs", "definitions"]) {
    if (schema[key] && typeof schema[key] === "object") {
      const defs = {};
      for (const [k, v] of Object.entries(schema[key])) {
        defs[k] = compactSchema(v, depth + 1);
      }
      out[key] = defs;
    }
  }
  if (depth === 0 && !out.type && !out.anyOf && !out.oneOf) {
    out.type = "object";
    if (!out.properties) out.properties = {};
  }
  return out;
}

export function mcpToolsToOpenAI(mcpTools) {
  return mcpTools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: trimDesc(tool.description || "", 220),
      parameters:
        tool.inputSchema && typeof tool.inputSchema === "object"
          ? compactSchema(tool.inputSchema, 0)
          : { type: "object", properties: {} },
    },
  }));
}

function serverNameOf(toolName) {
  const sep = typeof toolName === "string" ? toolName.indexOf("__") : -1;
  return sep > 0 ? toolName.slice(0, sep) : "mcp";
}

export function selectOpenAITools(mcpTools, messages, loadedServers = new Set()) {
  const allOpenAI = mcpToolsToOpenAI(mcpTools);
  const totalBytes = JSON.stringify(allOpenAI).length;
  if (totalBytes <= MAX_INLINE_SCHEMA_BYTES) {
    return { tools: allOpenAI, deferredServers: [] };
  }

  const byServer = new Map();
  for (const item of allOpenAI) {
    const srv = serverNameOf(item.function.name);
    if (!byServer.has(srv)) byServer.set(srv, []);
    byServer.get(srv).push(item);
  }

  const recentText = messages
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-4)
    .map((m) => m.content)
    .join(" ")
    .toLowerCase();

  const selectedServers = new Set(loadedServers);
  for (const srv of byServer.keys()) {
    if (recentText.includes(srv.toLowerCase())) {
      selectedServers.add(srv);
      continue;
    }
    const hints = SERVER_KEYWORDS[srv] || [];
    if (hints.some((kw) => recentText.includes(kw))) {
      selectedServers.add(srv);
    }
  }

  // 개인 OAuth Notion(notion-remote)과 공용 notion이 동시에 매칭되면 notion-remote를 우선 선택해 중복 토큰을 줄인다
  if (selectedServers.has("notion-remote") && selectedServers.has("notion") && !loadedServers.has("notion")) {
    selectedServers.delete("notion");
  }

  const selected = [];
  const deferredServers = [];
  for (const [srv, list] of byServer.entries()) {
    if (selectedServers.has(srv)) {
      selected.push(...list);
    } else {
      deferredServers.push({ name: srv, count: list.length });
    }
  }

  if (deferredServers.length > 0) {
    const summary = deferredServers.map((s) => `${s.name}(${s.count})`).join(", ");
    selected.push({
      type: "function",
      function: {
        name: LOAD_SERVER_TOOL,
        description: `아직 로드되지 않은 MCP 서버의 도구를 불러옵니다. 사용 가능한 추가 서버: ${summary}`,
        parameters: {
          type: "object",
          properties: {
            server: {
              type: "string",
              enum: deferredServers.map((s) => s.name),
              description: "도구를 불러올 MCP 서버 이름",
            },
          },
          required: ["server"],
        },
      },
    });
  }

  return { tools: selected, deferredServers: deferredServers.map((s) => s.name) };
}

export function extractMcpResultText(result) {
  if (!result) return "";
  if (Array.isArray(result.content)) {
    return result.content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item?.type === "text" && typeof item.text === "string") return item.text;
        return JSON.stringify(item);
      })
      .join("\n");
  }
  return typeof result === "string" ? result : JSON.stringify(result);
}

function parseMaskedHeader(raw) {
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const counts = {};
  for (const [k, v] of params.entries()) {
    const n = Number(v);
    if (k && Number.isFinite(n) && n > 0) counts[k] = n;
  }
  return Object.keys(counts).length > 0 ? counts : null;
}

export async function handleAgentApi(req, res, { gatewayUrl, consoleUrl, defaultAlias }) {
  const { pathname, search } = new URL(req.url || "/", "http://localhost");
  const isMcpMe = pathname.startsWith("/api/client/mcp/");
  if (pathname !== "/api/client/agent/tools" && pathname !== "/api/client/agent/run" && !isMcpMe) {
    return false;
  }
  // OAuth 콜백(GET)은 외부 인증 서버(Notion/Linear 등)에서 리다이렉트되므로 sec-fetch-site가 cross-site다
  const isOAuthCallback = pathname === "/api/client/mcp/oauth/callback" && req.method === "GET";
  if (!isOAuthCallback && isOtherSite(req)) {
    sendJson(res, 403, { error: { code: "forbidden", message: "다른 사이트에서 보낸 요청은 받지 않습니다." } });
    return true;
  }

  const cookieHeader = req.headers.cookie || "";
  const chatSession = sessionToken(cookieHeader);
  let employee;
  try {
    employee = await findEmployee(consoleUrl, chatSession);
  } catch {
    sendJson(res, 503, LOGIN_UNAVAILABLE);
    return true;
  }
  if (!employee) {
    if (isOAuthCallback) {
      res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><body><p>Prism 로그인이 만료되었습니다. 창을 닫고 다시 로그인해 주세요.</p></body></html>");
      return true;
    }
    sendJson(res, 401, LOGIN_REQUIRED);
    return true;
  }

  // 직원 개인 MCP OAuth / 토큰 연결 프록시 (/api/client/mcp/* -> console-api /auth/me/mcp/*)
  if (isMcpMe) {
    const suffix = pathname.slice("/api/client/mcp".length);
    const target = `${consoleUrl}/auth/me/mcp${suffix}${search}`;
    const bodyText = req.method === "GET" || req.method === "HEAD" || req.method === "DELETE" ? undefined : await readBody(req);
    const upstream = await fetch(target, {
      method: req.method,
      headers: {
        ...(bodyText ? { "Content-Type": "application/json" } : {}),
        ...(chatSession ? { Cookie: `${COOKIE}=${chatSession}` } : {}),
      },
      body: bodyText,
    });
    const raw = await upstream.text();
    let parsed = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }

    if (isOAuthCallback) {
      const ok = upstream.ok && parsed?.ok;
      const msg = ok
        ? `${parsed.display_name} 계정이 안전하게 연결되었습니다.`
        : parsed?.detail || "외부 MCP 계정 연결에 실패했습니다.";
      const safeHtml = String(msg)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
      const payload = JSON.stringify({
        type: "prism-mcp-oauth",
        ok: Boolean(ok),
        serverName: parsed?.server_name || "",
        displayName: parsed?.display_name || "",
        message: msg,
      })
        .replace(/</g, "\\u003c")
        .replace(/>/g, "\\u003e")
        .replace(/&/g, "\\u0026")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
      res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(
        `<!doctype html><html lang="ko"><body style="font-family:sans-serif;padding:24px;text-align:center;">` +
          `<h3>${ok ? "연결 완료" : "연결 실패"}</h3><p>${safeHtml}</p>` +
          `<script>try{if(window.opener){window.opener.postMessage(${payload},window.location.origin);window.close();}}catch(e){}</script>` +
          `<button onclick="window.close()">창 닫기</button></body></html>`,
      );
      return true;
    }

    if (upstream.status === 204) {
      res.writeHead(204);
      res.end();
      return true;
    }
    sendJson(res, upstream.status, parsed ?? { detail: raw || "오류가 발생했습니다." });
    return true;
  }

  const apiKey = prismKeyFor("general");
  if (!apiKey) {
    sendJson(res, 500, { error: { message: "Prism API 키가 설정되지 않았습니다." } });
    return true;
  }

  if (pathname === "/api/client/agent/tools") {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: { message: "GET 요청만 허용됩니다." } });
      return true;
    }
    try {
      const listed = await callPrismMcp(
        gatewayUrl,
        apiKey,
        { id: 1, method: "tools/list", params: {} },
        { "X-Prism-User": employee.employee_no },
      );
      if (!listed.ok || listed.json?.error) {
        sendJson(res, 502, {
          error: { message: listed.json?.error?.message || `MCP 도구 목록 조회 실패 (HTTP ${listed.status})` },
        });
        return true;
      }
      const rawTools = listed.json?.result?.tools || [];
      const tools = rawTools.map((t) => {
        const sep = t.name.indexOf("__");
        return {
          name: t.name,
          server: sep > 0 ? t.name.slice(0, sep) : "mcp",
          toolName: sep > 0 ? t.name.slice(sep + 2) : t.name,
          description: t.description || "",
        };
      });
      sendJson(res, 200, { tools });
    } catch (err) {
      sendJson(res, 502, {
        error: { message: err instanceof Error ? err.message : "MCP 게이트웨이에 연결할 수 없습니다." },
      });
    }
    return true;
  }

  // POST /api/client/agent/run (SSE 스트리밍 ReAct 에이전트)
  if (req.method !== "POST") {
    sendJson(res, 405, { error: { message: "POST 요청만 허용됩니다." } });
    return true;
  }
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    sendJson(res, 400, { error: { message: "요청 본문이 올바른 JSON이 아닙니다." } });
    return true;
  }

  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const incomingMessages = rawMessages
    .filter((m) => m && typeof m.role === "string" && typeof m.content === "string" && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content }));
  if (!prompt && incomingMessages.length === 0) {
    sendJson(res, 422, { error: { message: "에이전트에게 지시할 내용을 입력해 주세요." } });
    return true;
  }
  const references = Array.isArray(body.references) ? body.references : [];
  const model = (typeof body.model === "string" && body.model.trim()) || defaultAlias || "prism-auto";
  const maxSteps = Math.max(1, Math.min(Number(body.maxSteps) || DEFAULT_MAX_STEPS, 10));
  const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });

  const controller = new AbortController();
  res.on("close", () => controller.abort());

  sendSSE(res, "start", { runId, model, employee: employee.employee_no });

  let llmCalls = 0;
  let mcpCalls = 0;
  let blockedCalls = 0;
  let maskedCalls = 0;
  let promptTokens = 0;
  let completionTokens = 0;

  try {
    // 1. Prism MCP 게이트웨이에서 현재 키로 허용된 도구 목록을 가져온다
    const listed = await callPrismMcp(
      gatewayUrl,
      apiKey,
      { id: 1, method: "tools/list", params: {} },
      { "X-Prism-Run-Id": runId, "X-Prism-User": employee.employee_no },
      controller.signal,
    );
    const mcpTools = listed.ok && !listed.json?.error ? listed.json?.result?.tools || [] : [];
    const loadedServers = new Set();
    sendSSE(res, "tools_loaded", {
      count: mcpTools.length,
      tools: mcpTools.map((t) => t.name),
    });

    const messages =
      incomingMessages.length > 0
        ? [
            { role: "system", content: SYSTEM_PROMPT },
            ...incomingMessages.filter((m) => m.role !== "system"),
          ]
        : [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: prompt },
          ];

    let finalAnswer = "";
    let step = 0;

    for (step = 1; step <= maxSteps; step++) {
      if (controller.signal.aborted) break;
      sendSSE(res, "step_start", { step });

      const { tools: openAITools } = selectOpenAITools(mcpTools, messages, loadedServers);

      const prismMeta = {
        task: "agent",
        user: employee.employee_no,
        run_id: runId,
      };
      if (references.length > 0) {
        prismMeta.references = references;
      }
      const llmPayload = {
        model,
        messages,
        stream: false,
        prism: prismMeta,
      };
      if (openAITools.length > 0) {
        llmPayload.tools = openAITools;
        llmPayload.tool_choice = "auto";
      }

      const llmResp = await fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "X-Prism-Run-Id": runId,
        },
        body: JSON.stringify(llmPayload),
        signal: controller.signal,
      });
      llmCalls += 1;

      const llmData = await llmResp.json().catch(() => null);
      if (!llmResp.ok || !llmData) {
        const errMsg = llmData?.error?.message || `LLM 호출 실패 (HTTP ${llmResp.status})`;
        if (llmData?.error?.code === "personal_info_blocked") blockedCalls += 1;
        sendSSE(res, "error", { step, message: errMsg, code: llmData?.error?.code || "llm_error" });
        break;
      }

      if (llmData.usage) {
        promptTokens += Number(llmData.usage.prompt_tokens || 0);
        completionTokens += Number(llmData.usage.completion_tokens || 0);
      }
      const llmMasked = parseMaskedHeader(llmResp.headers.get("x-prism-masked"));
      if (llmMasked) maskedCalls += 1;

      const message = llmData.choices?.[0]?.message;
      if (!message) {
        sendSSE(res, "error", { step, message: "LLM 응답에서 메시지를 찾지 못했습니다." });
        break;
      }

      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      if (toolCalls.length === 0) {
        finalAnswer = typeof message.content === "string" ? message.content : "";
        sendSSE(res, "answer", { step, content: finalAnswer, masked: llmMasked });
        break;
      }

      messages.push({
        role: "assistant",
        content: message.content || null,
        tool_calls: toolCalls,
      });

      for (const tc of toolCalls) {
        if (controller.signal.aborted) break;
        const toolName = tc.function?.name || "";
        let parsedArgs = {};
        if (typeof tc.function?.arguments === "string" && tc.function.arguments.trim()) {
          try {
            parsedArgs = JSON.parse(tc.function.arguments);
          } catch {
            parsedArgs = { raw: tc.function.arguments };
          }
        }

        if (toolName === LOAD_SERVER_TOOL) {
          const targetSrv = typeof parsedArgs.server === "string" ? parsedArgs.server.trim() : "";
          const srvTools = mcpTools.filter((t) => serverNameOf(t.name) === targetSrv);
          if (srvTools.length > 0) {
            loadedServers.add(targetSrv);
            messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: `'${targetSrv}' 서버의 도구 ${srvTools.length}개를 로드했습니다: ${srvTools.map((t) => t.name).join(", ")}`,
            });
          } else {
            messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: `'${targetSrv}' 서버를 찾지 못했습니다.`,
            });
          }
          continue;
        }

        sendSSE(res, "tool_call", {
          step,
          callId: tc.id,
          name: toolName,
          arguments: parsedArgs,
        });

        const callResp = await callPrismMcp(
          gatewayUrl,
          apiKey,
          {
            id: step * 100 + mcpCalls + 1,
            method: "tools/call",
            params: { name: toolName, arguments: parsedArgs },
          },
          { "X-Prism-Run-Id": runId, "X-Prism-User": employee.employee_no },
          controller.signal,
        );
        mcpCalls += 1;

        const mcpStatus = callResp.headers.get("x-prism-mcp-status") || (callResp.ok ? "ok" : "upstream_error");
        const mcpMasked = parseMaskedHeader(callResp.headers.get("x-prism-mcp-masked"));
        const isError = Boolean(callResp.json?.error || callResp.json?.result?.isError || !callResp.ok);
        if (mcpStatus === "blocked_permission" || mcpStatus === "blocked_guardrail") {
          blockedCalls += 1;
        }
        if (mcpMasked) {
          maskedCalls += 1;
        }

        const resultText = callResp.json?.error
          ? callResp.json.error.message || "MCP 도구 호출 오류"
          : extractMcpResultText(callResp.json?.result) || callResp.raw || "(결과 없음)";

        const llmToolContent =
          resultText.length > MAX_TOOL_RESULT_CHARS
            ? `${resultText.slice(0, MAX_TOOL_RESULT_CHARS)}\n...(결과가 길어 일부 생략됨, 총 ${resultText.length}자)`
            : resultText;

        sendSSE(res, "tool_result", {
          step,
          callId: tc.id,
          name: toolName,
          status: mcpStatus,
          isError,
          masked: mcpMasked,
          logId: callResp.headers.get("x-prism-mcp-log-id"),
          preview: resultText.length > 600 ? `${resultText.slice(0, 600)}…` : resultText,
        });

        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: llmToolContent,
        });
      }
    }

    if (!finalAnswer && step > maxSteps && !controller.signal.aborted) {
      // 최대 도구 호출 단계에 도달하면 도구 없이 최종 요약 답변만 한 번 생성한다
      const summaryMessages = [
        ...messages,
        {
          role: "user",
          content:
            "도구 호출 단계 한도에 도달했습니다. 추가 도구 호출 없이 지금까지 조회한 결과만 바탕으로 사용자 요청에 대한 최종 요약 답변을 한국어로 작성하세요.",
        },
      ];
      const summaryResp = await fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "X-Prism-Run-Id": runId,
        },
        body: JSON.stringify({
          model,
          messages: summaryMessages,
          stream: false,
          prism: {
            task: "agent",
            user: employee.employee_no,
            run_id: runId,
          },
        }),
        signal: controller.signal,
      });
      llmCalls += 1;
      const summaryData = await summaryResp.json().catch(() => null);
      if (summaryResp.ok && summaryData?.choices?.[0]?.message?.content) {
        if (summaryData.usage) {
          promptTokens += Number(summaryData.usage.prompt_tokens || 0);
          completionTokens += Number(summaryData.usage.completion_tokens || 0);
        }
        finalAnswer = String(summaryData.choices[0].message.content);
        sendSSE(res, "answer", {
          step: maxSteps,
          content: finalAnswer,
          masked: parseMaskedHeader(summaryResp.headers.get("x-prism-masked")),
        });
      } else {
        sendSSE(res, "answer", {
          step: maxSteps,
          content: `최대 단계(${maxSteps}회)에 도달해 에이전트 실행을 마쳤습니다. 위 도구 실행 결과를 확인해 주세요.`,
        });
      }
    }
  } catch (err) {
    if (!controller.signal.aborted) {
      sendSSE(res, "error", {
        message: err instanceof Error ? err.message : "에이전트 실행 중 오류가 발생했습니다.",
      });
    }
  } finally {
    sendSSE(res, "done", {
      runId,
      llmCalls,
      mcpCalls,
      blockedCalls,
      maskedCalls,
      promptTokens,
      completionTokens,
    });
    if (!res.writableEnded) res.end();
  }
  return true;
}
