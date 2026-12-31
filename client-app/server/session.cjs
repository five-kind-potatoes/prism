// 챗봇 로그인. 아이디와 비밀번호는 console-api가 확인하고, 여기서는 로그인한 사람의 사번을 요청에 넣는다.
// 브라우저가 보낸 직원 ID는 믿지 않는다. 데스크톱 앱도 읽도록 CommonJS로 둔다.
const COOKIE = "prism_chat_session";

/** Cookie 헤더에서 로그인 값만 꺼낸다 */
function sessionToken(cookieHeader) {
  for (const part of (cookieHeader || "").split(";")) {
    const [name, value] = part.trim().split("=");
    if (name === COOKIE && /^[\w-]+$/.test(value || "")) return value;
  }
  return undefined;
}

/** console-api의 로그인 API를 부른다. 다른 쿠키나 헤더는 넘기지 않는다 */
function callAuth(consoleUrl, path, { token, body, method } = {}) {
  const headers = {};
  if (token) headers.Cookie = `${COOKIE}=${token}`;
  if (body) headers["Content-Type"] = "application/json";
  return fetch(`${consoleUrl}/auth/${path}`, {
    method: method ?? (/^me/.test(path) ? "GET" : "POST"),
    headers,
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
}

const login = (consoleUrl, { login_id, password }) =>
  callAuth(consoleUrl, "login", { body: { login_id, password, app: "chat" } });

const logout = (consoleUrl, token) => callAuth(consoleUrl, "logout?app=chat", { token });

// 회사 로그인을 시작한 브라우저인지 확인하는 쿠키
const TRY_COOKIE = "prism_chat_try";

/** 회사 로그인의 시작과 마침. 브라우저를 보낼 주소와 쿠키를 console-api가 정한다 */
function companyLogin(consoleUrl, step, search, cookieHeader) {
  const query = new URLSearchParams(search);
  query.set("app", "chat");
  const tried = (cookieHeader || "").match(/(?:^|;\s*)prism_chat_try=([\w-]+)/)?.[1];
  return fetch(`${consoleUrl}/auth/company/${step}?${query}`, {
    headers: tried ? { Cookie: `${TRY_COOKIE}=${tried}` } : {},
    redirect: "manual", // 따라가지 않고 브라우저에 넘긴다
    signal: AbortSignal.timeout(30_000),
  });
}

/** 지금 쓸 수 있는 로그인 방식 */
const loginMethods = (consoleUrl) => callAuth(consoleUrl, "methods");

/** 로그인 시간을 처음으로 되돌린다 */
const refresh = (consoleUrl, token) => callAuth(consoleUrl, "refresh?app=chat", { token });

/** 로그인한 직원. 로그인하지 않았으면 null이고, console-api가 답하지 못하면 오류를 던진다 */
async function findEmployee(consoleUrl, token) {
  if (!token) return null;
  const res = await callAuth(consoleUrl, "me?app=chat", { token });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`로그인을 확인하지 못했습니다 (HTTP ${res.status})`);
  return res.json();
}

/** 로그인한 직원이 이번 달에 쓴 금액과 한도. 보여 줄 것이 없거나 읽지 못하면 null이다 */
async function findUsage(consoleUrl, token) {
  if (!token) return null;
  const res = await callAuth(consoleUrl, "me/usage?app=chat", { token }).catch(() => null);
  return res?.ok ? res.json() : null;
}

/** 직원이 본인 것만 다루는 일: 한도 신청(budget-requests)과 개발 도구에 넣는 키(keys) */
const MINE = [
  ["GET", /^(budget-requests|keys)$/],
  ["POST", /^(budget-requests|keys)$/],
  ["POST", /^keys\/\d+\/rotate$/],
  ["DELETE", /^(budget-requests|keys)\/\d+$/],
];
const isMine = (method, path) => MINE.some(([m, paths]) => m === method && paths.test(path));

/** 본인의 것을 보거나 바꾼다. 누구의 것인지는 console-api가 로그인으로 정한다 */
function callMine(consoleUrl, token, { method, path, body }) {
  if (!isMine(method, path)) throw new Error("쓸 수 없는 주소입니다");
  return callAuth(consoleUrl, `me/${path}?app=chat`, { token, method, body });
}

/** 요청 본문의 직원 ID를 로그인한 사람의 사번으로 바꾼다 */
function withEmployee(body, employeeNo) {
  const parsed = JSON.parse(body);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SyntaxError("요청 본문은 JSON 객체여야 합니다");
  }
  const prism = parsed.prism && typeof parsed.prism === "object" ? parsed.prism : {};
  return JSON.stringify({ ...parsed, prism: { ...prism, user: employeeNo } });
}

/** 화면이 읽는 오류 모양. gateway의 오류와 같다 */
const LOGIN_REQUIRED = {
  error: { code: "login_required", message: "로그인이 필요합니다. 다시 로그인해 주세요." },
};
const LOGIN_UNAVAILABLE = {
  error: { code: "login_check_unavailable", message: "로그인을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요." },
};

module.exports = {
  COOKIE,
  sessionToken,
  login,
  logout,
  findEmployee,
  findUsage,
  isMine,
  callMine,
  companyLogin,
  loginMethods,
  refresh,
  withEmployee,
  LOGIN_REQUIRED,
  LOGIN_UNAVAILABLE,
};
