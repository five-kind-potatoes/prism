// 사내 업무·체험용 MCP 에이전트 백엔드 (ReAct 루프 + SSE 실시간 진행 상황 전송)
// 모든 LLM 호출(/v1/chat/completions)과 MCP 도구 호출(/mcp)에 같은 run_id를 붙여 Prism 콘솔에서 한 작업으로 추적할 수 있게 한다.
import crypto from "node:crypto";
import { prismKeyFor } from "./serviceKeys.cjs";
import { COOKIE, findEmployee, LOGIN_REQUIRED, LOGIN_UNAVAILABLE, sessionToken } from "./session.cjs";

const MAX_BODY_BYTES = 2_000_000;
const DEFAULT_MAX_STEPS = 12;
const MAX_META_ROUNDS = 6;
const MAX_INLINE_SCHEMA_BYTES = 24_000;
const AUTO_INLINE_SERVER_MAX_TOOLS = 6;
const MAX_ACTIVE_DEFERRED_TOOLS = 24;
const MAX_TOOL_RESULT_CHARS = 16_000;
const USE_TOOLS_NAME = "prism__use_tools";
const SEARCH_TOOLS_NAME = "prism__search_tools";

const BASE_SYSTEM_PROMPT = [
  "당신은 Prism MCP 게이트웨이 뒤에 연결된 사내 업무 에이전트입니다.",
  "주어진 MCP 도구만 사용해 사실을 확인하고 작업을 처리하세요.",
  "아래 도구 목차에 있는 도구가 아직 활성화되지 않았다면 prism__use_tools(tools: [...])로 딱 필요한 도구만 골라 활성화하거나, 이름을 모르겠으면 prism__search_tools(query)로 검색하세요.",
  "도구 조회 결과가 0건([])이거나 이미 필요한 사실을 확인했다면 같은 종류의 도구를 반복 호출하지 말고 즉시 간결하게 답변하세요.",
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

function shortToolNameOf(toolName) {
  const sep = typeof toolName === "string" ? toolName.indexOf("__") : -1;
  return sep > 0 ? toolName.slice(sep + 2) : toolName;
}

export function canonicalizeArgs(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalizeArgs).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeArgs(value[k])}`).join(",")}}`;
}

export function isEmptyMcpResult(text) {
  const trimmed = (text || "").trim();
  if (!trimmed || trimmed === "[]" || trimmed === "{}" || trimmed === "(결과 없음)" || trimmed === "null") {
    return true;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed.length === 0;
    if (parsed && typeof parsed === "object") {
      const vals = Object.values(parsed);
      if (vals.length === 0) return true;
      for (const key of ["items", "results", "data", "nodes", "issues", "pull_requests"]) {
        if (Array.isArray(parsed[key]) && parsed[key].length === 0 && (parsed.total_count === 0 || vals.length <= 2)) {
          return true;
        }
      }
    }
  } catch {
    // JSON이 아니면 일반 텍스트 결과로 간주한다
  }
  return false;
}

function formatToolResultForLlm(resultText, { isError, mcpStatus }) {
  const trimmed =
    resultText.length > MAX_TOOL_RESULT_CHARS
      ? `${resultText.slice(0, MAX_TOOL_RESULT_CHARS)}\n...(결과가 길어 일부 생략됨, 총 ${resultText.length}자)`
      : resultText;
  if (mcpStatus === "blocked_permission" || mcpStatus === "blocked_guardrail") {
    return `[정책 차단] ${trimmed}\n(보안 정책에 의해 차단되었습니다. 우회하지 말고 사용자에게 차단 사유를 명확히 안내하세요.)`;
  }
  if (isError) {
    return `[도구 오류] ${trimmed}\n(파라미터를 확인하거나 수행할 수 없는 요청이면 사용자에게 안내하세요.)`;
  }
  if (isEmptyMcpResult(trimmed)) {
    return "(조회 성공 — 조건에 맞는 항목이 0건입니다. 같은 조건으로 다른 검색 도구를 반복 호출하지 말고 0건임을 그대로 안내하세요.)";
  }
  return trimmed;
}

export function buildToolCatalogPrompt(mcpTools) {
  const allOpenAI = mcpToolsToOpenAI(mcpTools);
  if (JSON.stringify(allOpenAI).length <= MAX_INLINE_SCHEMA_BYTES) {
    return BASE_SYSTEM_PROMPT;
  }

  const byServer = new Map();
  for (const tool of mcpTools) {
    const srv = serverNameOf(tool.name);
    if (!byServer.has(srv)) byServer.set(srv, []);
    byServer.get(srv).push(shortToolNameOf(tool.name));
  }

  const lines = [
    BASE_SYSTEM_PROMPT,
    "",
    "### 사용 가능한 MCP 도구 목차",
    "아래 도구 중 소형 서버는 바로 호출할 수 있고, 대형 서버 도구는 먼저 `prism__use_tools(tools: [\"서버__도구명\"])`로 꼭 필요한 도구 몇 개만 활성화한 뒤 호출하세요.",
  ];
  for (const [srv, names] of byServer.entries()) {
    const statusTag = names.length <= AUTO_INLINE_SERVER_MAX_TOOLS ? "바로 사용 가능" : "필요시 활성화";
    const preview = names.slice(0, 28).join(", ");
    const more = names.length > 28 ? ` 외 ${names.length - 28}개 (prism__search_tools로 검색)` : "";
    lines.push(`- ${srv} (${names.length}개, ${statusTag}): ${preview}${more}`);
  }
  return lines.join("\n");
}

export function searchMcpTools(mcpTools, query, serverFilter = "") {
  const srvFilter = (serverFilter || "").trim().toLowerCase();
  const fullQuery = (query || "").trim().toLowerCase();
  const terms = fullQuery
    .split(/[\s,/_-]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const scored = [];
  for (const tool of mcpTools) {
    const srv = serverNameOf(tool.name).toLowerCase();
    if (srvFilter && srv !== srvFilter) continue;
    const nameL = tool.name.toLowerCase();
    const descL = (tool.description || "").toLowerCase();
    let score = 0;
    if (fullQuery && nameL.includes(fullQuery)) {
      score += 8;
    }
    if (terms.length === 0) {
      score = 1;
    } else {
      for (const term of terms) {
        if (nameL.includes(term)) score += 3;
        if (srv.includes(term)) score += 2;
        if (descL.includes(term)) score += 1;
      }
    }
    if (score > 0) {
      scored.push({ tool, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
  return scored.slice(0, 8).map((s) => s.tool);
}

export function selectOpenAITools(mcpTools, activeToolNames = new Set()) {
  const allOpenAI = mcpToolsToOpenAI(mcpTools);
  const totalBytes = JSON.stringify(allOpenAI).length;
  if (totalBytes <= MAX_INLINE_SCHEMA_BYTES) {
    return { tools: allOpenAI, deferredCount: 0 };
  }

  const byServer = new Map();
  for (const item of allOpenAI) {
    const srv = serverNameOf(item.function.name);
    if (!byServer.has(srv)) byServer.set(srv, []);
    byServer.get(srv).push(item);
  }

  const selected = [];
  let deferredCount = 0;
  const deferredServerNames = [];

  for (const [srv, list] of byServer.entries()) {
    const autoInline = list.length <= AUTO_INLINE_SERVER_MAX_TOOLS;
    let srvHasDeferred = false;
    for (const item of list) {
      if (autoInline || activeToolNames.has(item.function.name)) {
        selected.push(item);
      } else {
        deferredCount += 1;
        srvHasDeferred = true;
      }
    }
    if (srvHasDeferred) deferredServerNames.push(srv);
  }

  if (deferredCount > 0) {
    selected.push(
      {
        type: "function",
        function: {
          name: USE_TOOLS_NAME,
          description: `도구 목차에서 이번 작업에 꼭 필요한 MCP 도구만 골라 활성화합니다(한 번에 최대 10개). 대상 서버: ${deferredServerNames.join(", ")}`,
          parameters: {
            type: "object",
            properties: {
              tools: {
                type: "array",
                items: { type: "string" },
                description: "활성화할 전체 도구 이름 목록 (예: [\"github__list_pull_requests\", \"notion-remote__notion-search\"])",
              },
            },
            required: ["tools"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: SEARCH_TOOLS_NAME,
          description: "키워드로 필요한 MCP 도구를 검색하고 상위 일치 도구를 즉시 활성화합니다.",
          parameters: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: "찾으려는 기능 키워드 (예: \"pull request\", \"slack channel\", \"notion page\")",
              },
              server: {
                type: "string",
                description: "특정 서버 안에서만 검색할 때 서버 이름 지정 (선택)",
              },
            },
            required: ["query"],
          },
        },
      },
    );
  }

  return { tools: selected, deferredCount };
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
  const maxSteps = Math.max(1, Math.min(Number(body.maxSteps) || DEFAULT_MAX_STEPS, 16));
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
    const activeToolNames = new Set();
    const toolByFullName = new Map(mcpTools.map((t) => [t.name, t]));
    const callCache = new Map();
    const toolCallCounts = new Map();

    const activateTool = (name) => {
      if (!toolByFullName.has(name)) return false;
      activeToolNames.delete(name);
      activeToolNames.add(name);
      while (activeToolNames.size > MAX_ACTIVE_DEFERRED_TOOLS) {
        const oldest = activeToolNames.values().next().value;
        activeToolNames.delete(oldest);
      }
      return true;
    };

    sendSSE(res, "tools_loaded", {
      count: mcpTools.length,
      tools: mcpTools.map((t) => t.name),
    });

    const systemPrompt = buildToolCatalogPrompt(mcpTools);
    const messages =
      incomingMessages.length > 0
        ? [
            { role: "system", content: systemPrompt },
            ...incomingMessages.filter((m) => m.role !== "system"),
          ]
        : [
            { role: "system", content: systemPrompt },
            { role: "user", content: prompt },
          ];

    let finalAnswer = "";
    let workStep = 0;
    let metaRounds = 0;
    let rpcSeq = 10;

    while (workStep < maxSteps && metaRounds < MAX_META_ROUNDS) {
      if (controller.signal.aborted) break;
      const displayStep = workStep + 1;
      sendSSE(res, "step_start", { step: displayStep });
      sendSSE(res, "status", {
        step: displayStep,
        message: workStep === 0 && metaRounds === 0 ? "요청 분석 중..." : `${displayStep}단계 실행 중...`,
      });

      const { tools: openAITools } = selectOpenAITools(mcpTools, activeToolNames);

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
        sendSSE(res, "error", { step: displayStep, message: errMsg, code: llmData?.error?.code || "llm_error" });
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
        sendSSE(res, "error", { step: displayStep, message: "LLM 응답에서 메시지를 찾지 못했습니다." });
        break;
      }

      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      if (toolCalls.length === 0) {
        finalAnswer = typeof message.content === "string" ? message.content : "";
        sendSSE(res, "answer", { step: displayStep, content: finalAnswer, masked: llmMasked });
        break;
      }

      messages.push({
        role: "assistant",
        content: message.content || null,
        tool_calls: toolCalls,
      });

      const parsedCalls = toolCalls.map((tc) => {
        const toolName = tc.function?.name || "";
        let parsedArgs = {};
        if (typeof tc.function?.arguments === "string" && tc.function.arguments.trim()) {
          try {
            parsedArgs = JSON.parse(tc.function.arguments);
          } catch {
            parsedArgs = { raw: tc.function.arguments };
          }
        }
        return { tc, toolName, parsedArgs };
      });

      const isMetaOnly = parsedCalls.every(
        ({ toolName }) => toolName === USE_TOOLS_NAME || toolName === SEARCH_TOOLS_NAME,
      );
      if (isMetaOnly) {
        metaRounds += 1;
        sendSSE(res, "status", { step: displayStep, message: "필요한 MCP 도구 준비 중..." });
      } else {
        workStep += 1;
      }

      // 같은 턴의 모든 도구 호출을 병렬 실행하되, 결과는 요청 순서대로 messages에 쌓는다
      const resolvedResults = await Promise.all(
        parsedCalls.map(async ({ tc, toolName, parsedArgs }) => {
          if (controller.signal.aborted) {
            return { tool_call_id: tc.id, content: "요청이 중단되었습니다." };
          }

          if (toolName === USE_TOOLS_NAME) {
            const requested = Array.isArray(parsedArgs.tools) ? parsedArgs.tools.slice(0, 10) : [];
            const enabled = [];
            const missing = [];
            for (const rawName of requested) {
              const candidate = String(rawName || "").trim();
              if (!candidate) continue;
              if (activateTool(candidate)) {
                enabled.push(candidate);
              } else {
                const byShort = mcpTools.filter((t) => shortToolNameOf(t.name) === candidate);
                if (byShort.length === 1 && activateTool(byShort[0].name)) {
                  enabled.push(byShort[0].name);
                } else {
                  missing.push(candidate);
                }
              }
            }
            const parts = [];
            if (enabled.length > 0) parts.push(`도구 ${enabled.length}개를 활성화했습니다: ${enabled.join(", ")}`);
            if (missing.length > 0) {
              parts.push(`찾지 못한 도구: ${missing.join(", ")} (prism__search_tools로 정확한 이름을 검색하세요)`);
            }
            return { tool_call_id: tc.id, content: parts.join("\n") || "활성화할 도구 이름을 지정해 주세요." };
          }

          if (toolName === SEARCH_TOOLS_NAME) {
            const query = typeof parsedArgs.query === "string" ? parsedArgs.query : "";
            const server = typeof parsedArgs.server === "string" ? parsedArgs.server : "";
            const matches = searchMcpTools(mcpTools, query, server);
            if (matches.length === 0) {
              return { tool_call_id: tc.id, content: `'${query}'에 해당하는 MCP 도구를 찾지 못했습니다.` };
            }
            const autoEnabled = [];
            for (const m of matches.slice(0, 5)) {
              if (activateTool(m.name)) autoEnabled.push(m.name);
            }
            const listText = matches
              .map((m) => `- ${m.name}: ${trimDesc(m.description || "", 120)}`)
              .join("\n");
            return {
              tool_call_id: tc.id,
              content: `일치하는 도구 ${matches.length}건 (상위 ${autoEnabled.length}개 자동 활성화 완료):\n${listText}`,
            };
          }

          // 중복 호출 캐시 확인
          const cacheKey = `${toolName}::${canonicalizeArgs(parsedArgs)}`;
          const countSoFar = (toolCallCounts.get(toolName) || 0) + 1;
          toolCallCounts.set(toolName, countSoFar);

          if (callCache.has(cacheKey)) {
            const cached = callCache.get(cacheKey);
            sendSSE(res, "tool_call", {
              step: displayStep,
              callId: tc.id,
              name: toolName,
              arguments: parsedArgs,
            });
            sendSSE(res, "tool_result", {
              step: displayStep,
              callId: tc.id,
              name: toolName,
              status: cached.status,
              isError: cached.isError,
              masked: cached.masked,
              logId: cached.logId,
              latencyMs: 0,
              cached: true,
              preview: cached.preview,
            });
            return {
              tool_call_id: tc.id,
              content:
                `[중복 호출 방지: 이미 동일한 인자로 조회한 결과입니다. 같은 호출을 반복하지 말고 지금까지 확보한 결과로 답변하세요.]\n` +
                cached.llmContent,
            };
          }

          sendSSE(res, "tool_call", {
            step: displayStep,
            callId: tc.id,
            name: toolName,
            arguments: parsedArgs,
          });

          const startedAt = Date.now();
          const rpcId = ++rpcSeq;
          const callResp = await callPrismMcp(
            gatewayUrl,
            apiKey,
            {
              id: rpcId,
              method: "tools/call",
              params: { name: toolName, arguments: parsedArgs },
            },
            { "X-Prism-Run-Id": runId, "X-Prism-User": employee.employee_no },
            controller.signal,
          );
          const latencyMs = Date.now() - startedAt;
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

          const llmBase = formatToolResultForLlm(resultText, { isError, mcpStatus });
          const repeatHint =
            countSoFar >= 3
              ? `\n[반복 주의: '${toolName}' 도구를 이미 ${countSoFar}회 호출했습니다. 추가 반복을 멈추고 지금까지 확보한 정보로 답변하세요.]`
              : "";
          const preview = resultText.length > 600 ? `${resultText.slice(0, 600)}…` : resultText;
          const logId = callResp.headers.get("x-prism-mcp-log-id");

          if (!isError) {
            callCache.set(cacheKey, {
              llmContent: llmBase,
              preview,
              status: mcpStatus,
              isError,
              masked: mcpMasked,
              logId,
            });
          }

          sendSSE(res, "tool_result", {
            step: displayStep,
            callId: tc.id,
            name: toolName,
            status: mcpStatus,
            isError,
            masked: mcpMasked,
            logId,
            latencyMs,
            cached: false,
            preview,
          });

          return {
            tool_call_id: tc.id,
            content: llmBase + repeatHint,
          };
        }),
      );

      for (const item of resolvedResults) {
        messages.push({
          role: "tool",
          tool_call_id: item.tool_call_id,
          content: item.content,
        });
      }
    }

    if (!finalAnswer && (workStep >= maxSteps || metaRounds >= MAX_META_ROUNDS) && !controller.signal.aborted) {
      sendSSE(res, "status", { step: workStep, message: "최종 답변 정리 중..." });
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
          step: workStep || 1,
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
