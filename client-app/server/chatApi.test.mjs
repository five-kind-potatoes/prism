import http from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleChatApi } from "./chatApi.mjs";
import { sessionToken, withEmployee } from "./session.cjs";

const servers = [];
async function serve(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

let base;
let received; // gateway가 받은 요청
let budgetCall; // console-api가 받은 한도 신청
let companyCall; // console-api가 받은 회사 로그인 요청
let isConsoleDown = false;

beforeAll(async () => {
  const consoleUrl = await serve(async (req, res) => {
    if (isConsoleDown) return req.socket.destroy();
    const reply = (status, data, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(data));
    };
    if (req.url === "/auth/login") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { password, app } = JSON.parse(body);
      if (app !== "chat" || password !== "right") return reply(401, { detail: "틀림" });
      return reply(200, { name: "박민재" }, { "Set-Cookie": "prism_chat_session=good; HttpOnly" });
    }
    if (req.url === "/auth/me?app=chat" && req.headers.cookie === "prism_chat_session=good") {
      return reply(200, { employee_no: "emp-027", name: "박민재", team: null });
    }
    if (req.url === "/auth/me/usage?app=chat" && req.headers.cookie === "prism_chat_session=good") {
      return reply(200, { used_usd: "1.5", limit_usd: "10" });
    }
    if (/^\/auth\/me\/(budget-requests|keys)/.test(req.url) && req.headers.cookie === "prism_chat_session=good") {
      let body = "";
      for await (const chunk of req) body += chunk;
      budgetCall = { url: req.url, method: req.method, body: body && JSON.parse(body) };
      if (req.method === "DELETE") return res.writeHead(204).end();
      return req.method === "POST" ? reply(409, { detail: "이미 있음" }) : reply(200, []);
    }
    if (req.url === "/auth/refresh?app=chat" && req.method === "POST" && req.headers.cookie === "prism_chat_session=good") {
      return reply(200, { expires_in: 10800 }, { "Set-Cookie": "prism_chat_session=good; Max-Age=10800" });
    }
    if (req.url === "/auth/methods") return reply(200, { password: true, company: true });
    if (req.url.startsWith("/auth/company/")) {
      companyCall = { url: req.url, cookie: req.headers.cookie };
      res.writeHead(303, { Location: "https://company.example/x", "Set-Cookie": ["a=1", "b=2"] });
      return res.end();
    }
    return reply(401, { detail: "로그인이 필요합니다" });
  });
  const gatewayUrl = await serve(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    received = { url: req.url, headers: req.headers, body: body && JSON.parse(body) };
    res.end("{}");
  });
  base = await serve(async (req, res) => {
    const isDone = await handleChatApi(req, res, { gatewayUrl, consoleUrl });
    if (!isDone) res.end("화면");
  });
});
beforeEach(() => {
  received = undefined;
  isConsoleDown = false;
});
afterAll(() => servers.forEach((server) => server.close()));

const cookie = "other=1; prism_chat_session=good; prism_console_session=admin";
const ask = (headers = {}, body = { model: "a", prism: { user: "emp-001", restart: true } }) =>
  fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify(body) });

describe("챗봇 로그인", () => {
  it("한도 신청은 로그인한 사람의 쿠키만 붙여 넘긴다", async () => {
    const path = `${base}/api/client/budget-requests`;
    const send = (method, url = path, headers = { cookie }, body = undefined) => fetch(url, { method, headers, body });
    expect((await send("GET", path, {})).status).toBe(401);
    expect(budgetCall).toBeUndefined();
    expect(await (await send("GET")).json()).toEqual([]);
    const body = JSON.stringify({ amount_usd: "5", reason: "보고서" });
    const refused = await send("POST", path, { cookie }, body);
    expect([refused.status, await refused.json()]).toEqual([409, { detail: "이미 있음" }]);
    expect(budgetCall).toEqual({ url: "/auth/me/budget-requests?app=chat", method: "POST", body: JSON.parse(body) });
    expect((await send("DELETE", `${path}/7`)).status).toBe(200);
    expect(budgetCall.url).toBe("/auth/me/budget-requests/7?app=chat");
    expect((await send("DELETE")).status).toBe(405);
    expect((await send("POST", `${path}/7/rotate`)).status).toBe(405);
    expect((await send("POST", path, { cookie }, "{")).status).toBe(422);
    expect((await send("POST", path, { cookie, "sec-fetch-site": "cross-site" }, body)).status).toBe(403);
  });

  it("개발 도구 키도 정해 둔 주소로만 넘긴다", async () => {
    const path = `${base}/api/client/keys`;
    const send = (method, url, body) => fetch(url, { method, headers: { cookie }, body });
    expect((await send("GET", path)).status).toBe(200);
    expect(budgetCall.url).toBe("/auth/me/keys?app=chat");
    await send("POST", `${path}/7/rotate`, "{}");
    expect(budgetCall).toEqual({ url: "/auth/me/keys/7/rotate?app=chat", method: "POST", body: {} });
    await send("DELETE", `${path}/7`);
    expect(budgetCall.url).toBe("/auth/me/keys/7?app=chat");
    for (const [method, url] of [["GET", `${path}/7`], ["PUT", path], ["POST", `${path}/7/limits`], ["DELETE", `${path}/7%2F..%2F8`]]) {
      expect((await send(method, url)).status).toBe(405);
    }
  });

  it("연결 프로그램은 로그인해야 받는다", async () => {
    const path = `${base}/api/client/setup`;
    expect((await fetch(path)).status).toBe(401);
    expect((await fetch(path, { headers: { cookie } })).status).toBe(404); // 시험 서버에는 파일이 없다
  });

  it("로그인하지 않으면 AI에 보내지 않는다", async () => {
    const res = await ask();
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe("login_required");
    for (const path of ["/v1/key", "/api/client/aliases", "/api/client/me", "/api/client/usage", "/api/github/repos"]) {
      expect((await fetch(base + path)).status).toBe(401);
    }
    expect(received).toBeUndefined();
  });

  it("브라우저가 보낸 직원 ID, 키, 쿠키 대신 서버가 아는 값을 보낸다", async () => {
    const res = await ask({ cookie, authorization: "Bearer mine", "x-api-key": "mine", "x-app-service": "hr-leave" });
    expect(res.status).toBe(200);
    expect(received.body).toEqual({ model: "a", prism: { user: "emp-027", restart: true } });
    expect(received.headers.authorization).toBe("Bearer prism-local-hr-leave");
    expect(received.headers).not.toHaveProperty("cookie");
    expect(received.headers).not.toHaveProperty("x-api-key");
  });

  it("다른 주소인 척 돌려 써도 로그인을 확인한다", async () => {
    // fetch는 주소를 미리 정리하므로 http로 그대로 보낸다
    const { port } = new URL(base);
    const status = await new Promise((resolve) =>
      http.get({ port, path: "/health/../v1/key" }, (res) => resolve(res.resume().statusCode)),
    );
    expect(status).toBe(401);
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect(received.headers).not.toHaveProperty("authorization");
  });

  it("다른 사이트가 시킨 요청은 거부한다", async () => {
    for (const site of ["cross-site", "same-site"]) {
      expect((await ask({ cookie, "sec-fetch-site": site })).status).toBe(403);
    }
    expect(received).toBeUndefined();
  });

  it("맞는 비밀번호에만 쿠키를 준다", async () => {
    const login = (body) => fetch(`${base}/api/client/login`, { method: "POST", body });
    const ok = await login(JSON.stringify({ login_id: "emp-027", password: "right", app: "console" }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toContain("prism_chat_session=good");
    const wrong = await login(JSON.stringify({ login_id: "emp-027", password: "x" }));
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get("set-cookie")).toBeNull();
    for (const body of ["{", "null", "x".repeat(20_000)]) expect((await login(body)).status).toBe(422);
    expect((await fetch(`${base}/api/client/login`)).status).toBe(405);
  });

  it("로그인 시간을 늘리고 늘어난 쿠키를 넘긴다", async () => {
    const refresh = (headers) => fetch(`${base}/api/client/refresh`, { method: "POST", headers });
    const ok = await refresh({ cookie });
    expect((await ok.json()).expires_in).toBe(10800);
    expect(ok.headers.get("set-cookie")).toContain("Max-Age=10800");
    expect((await refresh({})).status).toBe(401);
    expect((await refresh({ cookie, "sec-fetch-site": "cross-site" })).status).toBe(403);
  });

  it("로그인한 본인의 사용액만 보낸다", async () => {
    const res = await fetch(`${base}/api/client/usage?user=emp-001`, { headers: { cookie } });
    expect(await res.json()).toEqual({ used_usd: "1.5", limit_usd: "10" });
  });

  it("로그인을 확인할 수 없으면 보내지 않는다", async () => {
    isConsoleDown = true;
    expect((await ask({ cookie })).status).toBe(503);
    expect(received).toBeUndefined();
  });

  it("회사 로그인은 다른 사이트에서 와도 받고, 이 로그인의 쿠키만 넘긴다", async () => {
    const res = await fetch(`${base}/api/client/company/callback?code=c&state=s&app=console`, {
      headers: { cookie: `${cookie}; prism_chat_try=t-1`, "sec-fetch-site": "cross-site" },
      redirect: "manual",
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://company.example/x");
    expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(companyCall).toEqual({ url: "/auth/company/callback?code=c&state=s&app=chat", cookie: "prism_chat_try=t-1" });
    expect(await (await fetch(`${base}/api/client/methods`)).json()).toEqual({ password: true, company: true });
    isConsoleDown = true;
    const failed = await fetch(`${base}/api/client/company/start`, { redirect: "manual" });
    expect(failed.headers.get("location")).toBe("/?login_error=failed");
  });

  it("JSON 객체가 아닌 본문은 보내지 않는다", async () => {
    expect((await ask({ cookie }, [1])).status).toBe(400);
    expect(received).toBeUndefined();
  });
});

it("로그인 쿠키만 골라 읽고, 이상한 prism 값도 사번으로 바꾼다", () => {
  expect(sessionToken(cookie)).toBe("good");
  expect(sessionToken("prism_chat_session=")).toBeUndefined();
  expect(sessionToken(undefined)).toBeUndefined();
  expect(JSON.parse(withEmployee('{"prism":"x"}', "emp-027"))).toEqual({ prism: { user: "emp-027" } });
});
