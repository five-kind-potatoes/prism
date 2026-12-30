import type { Employee } from "../types";

// 로그인한 직원. 화면을 그리기 전에 한 번만 정하고, 페이지가 열려 있는 동안 바꾸지 않는다.
// 이름과 사번은 화면에 보여 주고 대화를 나눠 저장하는 데만 쓴다. AI 요청의 직원 ID는 서버가 넣는다.
let current: Employee | null = null;

export const currentEmployeeNo = (): string | undefined => current?.employee_no;

/** 로그인하지 않았으면 null. 서버가 답하지 못하면 오류를 던진다 */
export async function loadEmployee(): Promise<Employee | null> {
  if (window.prismDesktop) {
    current = await window.prismDesktop.me();
    return current;
  }
  const res = await fetch("/api/client/me");
  if (res.status !== 401 && !res.ok) throw new Error("로그인을 확인하지 못했습니다.");
  current = res.ok ? ((await res.json()) as Employee) : null;
  return current;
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
    : "로그인하지 못했습니다. 잠시 후 다시 시도해 주세요.";
}

export async function logout(): Promise<void> {
  if (window.prismDesktop) await window.prismDesktop.logout();
  else await fetch("/api/client/logout", { method: "POST" });
  location.reload();
}
