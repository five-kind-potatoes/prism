import type { Employee, MineCall, MyBudgetRequest, MyUsage, OwnKeys } from "../types";

// 로그인한 직원. 화면을 그리기 전에 한 번만 정하고, 페이지가 열려 있는 동안 바꾸지 않는다.
// 이름과 사번은 화면에 보여 주고 대화를 나눠 저장하는 데만 쓴다. AI 요청의 직원 ID는 서버가 넣는다.
let current: Employee | null = null;

export const currentEmployeeNo = (): string | undefined => current?.employee_no;

/** 로그인하지 않았으면 null. 서버가 답하지 못하면 오류를 던진다 */
export async function loadEmployee(): Promise<Employee | null> {
  current = window.prismDesktop ? await window.prismDesktop.me() : await askEmployee("me", "GET");
  return current;
}

async function askEmployee(path: string, method: string): Promise<Employee | null> {
  const res = await fetch(`/api/client/${path}`, { method });
  if (res.status !== 401 && !res.ok) throw new Error("로그인을 확인하지 못했습니다.");
  return res.ok ? ((await res.json()) as Employee) : null;
}

/** 본인이 이번 달에 쓴 금액과 한도. 읽지 못하면 null이다 */
export async function loadUsage(): Promise<MyUsage | null> {
  try {
    if (window.prismDesktop) return await window.prismDesktop.usage();
    const res = await fetch("/api/client/usage");
    return res.ok ? ((await res.json()) as MyUsage | null) : null;
  } catch {
    return null;
  }
}

export const dollars = (amount: number) => `$${amount.toFixed(2)}`;

/** 화면에 보일 사용액. 한도가 없고 쓴 금액도 없으면 보이지 않는다 */
export function usageLabel(usage: MyUsage | null): string {
  if (!usage) return "";
  const used = Number(usage.used_usd);
  if (usage.limit_usd === null) return used > 0 ? `${dollars(used)} 사용` : "";
  const limit = Number(usage.limit_usd);
  return `${dollars(used)} 사용 · ${dollars(Math.max(limit - used, 0))} 남음`;
}

/** 실패하면 서버가 알려준 까닭을 담아 오류를 던진다 */
async function callMine({ method, path, body }: MineCall): Promise<unknown> {
  let result: { ok: boolean; data: unknown };
  try {
    if (window.prismDesktop) {
      result = await window.prismDesktop.mine({ method, path, body });
    } else {
      const res = await fetch(`/api/client/${path}`, {
        method,
        headers: body && { "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      });
      result = { ok: res.ok, data: await res.json().catch(() => null) };
    }
  } catch {
    result = { ok: false, data: null };
  }
  if (result.ok) return result.data;
  const detail = (result.data as { detail?: unknown } | null)?.detail;
  // 입력 형식이 틀리면 detail이 글자가 아니라 목록으로 온다
  throw new Error(typeof detail === "string" ? `${detail}.` : "처리하지 못했습니다. 잠시 후 다시 시도해 주세요.");
}

/** 내 한도 신청. 최근 것부터 */
export const loadBudgetRequests = async () => (await callMine({ method: "GET", path: "budget-requests" })) as MyBudgetRequest[];

export async function sendBudgetRequest(amount_usd: string, reason: string): Promise<void> {
  await callMine({ method: "POST", path: "budget-requests", body: { amount_usd, reason } });
}

export async function cancelBudgetRequest(id: number): Promise<void> {
  await callMine({ method: "DELETE", path: `budget-requests/${id}` });
}

/** 개발 도구에 넣는 내 키. 최근 것부터 */
export const loadOwnKeys = async () => (await callMine({ method: "GET", path: "keys" })) as OwnKeys;

/** 키 원문을 돌려준다. 다시 볼 수 없다 */
export async function issueOwnKey(name: string, expires_in_days: number): Promise<string> {
  const made = await callMine({ method: "POST", path: "keys", body: { name, expires_in_days } });
  return (made as { key: string }).key;
}

/** 새 키의 원문을 돌려준다. 이전 키는 하루 뒤에 멈춘다 */
export async function rotateOwnKey(id: number): Promise<string> {
  const made = await callMine({ method: "POST", path: `keys/${id}/rotate`, body: { expires_in_days: 90 } });
  return (made as { key: string }).key;
}

export async function revokeOwnKey(id: number): Promise<void> {
  await callMine({ method: "DELETE", path: `keys/${id}` });
}

/** 남은 로그인 시간(초). isRefresh면 처음부터 다시 센다. 로그인이 끝났으면 0이다 */
export async function secondsLeft(isRefresh: boolean): Promise<number> {
  const desktop = window.prismDesktop;
  const found = isRefresh
    ? await (desktop ? desktop.refresh() : askEmployee("refresh", "POST"))
    : await (desktop ? desktop.me() : askEmployee("me", "GET"));
  // 다른 탭에서 다른 직원으로 로그인했으면 이 탭의 로그인은 끝난 것이다
  return found?.employee_no === current?.employee_no ? (found?.expires_in ?? 0) : 0;
}

/** 회사 로그인을 마치지 못하고 돌아온 까닭. console-api(app/company_login.py)가 주소에 붙여 보낸다 */
const REASONS: Record<string, string> = {
  off: "회사 로그인 사용 중지 상태.",
  unknown: "프리즘 미등록 직원. 전체 관리자에게 등록 요청 필요.",
  other_account: "다른 회사 계정과 연결된 직원. 전체 관리자에게 연결 해제 요청 필요.",
  cancelled: "회사 로그인 취소 또는 거절.",
  expired: "로그인 시간 초과 또는 다른 창에서 시작한 로그인. 재시도 필요.",
  failed: "회사 로그인 서버 연결 실패. 잠시 후 재시도.",
};

/** 주소에서 결과를 한 번 읽고 지운다. 새로고침하면 다시 나오지 않는다 */
export function takeLoginError(): string {
  const code = new URLSearchParams(location.search).get("login_error");
  if (code === null) return "";
  history.replaceState(null, "", location.pathname + location.hash);
  return REASONS[code] ?? REASONS.failed;
}

export const COMPANY_LOGIN_URL = "/api/client/company/start";

/** 직원이 지금 쓸 수 있는 로그인 방식. 데스크톱 앱은 아직 비밀번호만 된다 */
export async function loadLoginMethods(): Promise<{ password: boolean; company: boolean }> {
  try {
    if (!window.prismDesktop) {
      const res = await fetch("/api/client/methods");
      if (res.ok) return await res.json();
    }
  } catch {
    // 방식을 읽지 못하면 비밀번호 칸을 보여 준다
  }
  return { password: true, company: false };
}

/** 실패한 까닭. 성공하면 undefined */
export async function login(loginId: string, password: string): Promise<string | undefined> {
  const body = { login_id: loginId.trim(), password };
  let result: { ok: boolean; detail?: unknown };
  try {
    if (window.prismDesktop) {
      result = await window.prismDesktop.login(body);
    } else {
      const res = await fetch("/api/client/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => null)) as { detail?: unknown } | null;
      result = { ok: res.ok, detail: data?.detail };
    }
  } catch {
    result = { ok: false };
  }
  if (result.ok) {
    location.reload(); // 앞사람의 대화가 화면에 남지 않도록 페이지를 새로 연다
    return undefined;
  }
  return typeof result.detail === "string"
    ? `${result.detail}.`
    : "로그인 실패. 잠시 후 재시도.";
}

export async function logout(): Promise<void> {
  if (window.prismDesktop) await window.prismDesktop.logout();
  else await fetch("/api/client/logout", { method: "POST" });
  location.reload();
}
