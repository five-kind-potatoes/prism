import type { ConsoleReply, MySecurityExceptions, SecurityExceptionCall } from "../types";

/** 실패하면 서버가 알려준 까닭을 담아 오류를 던진다 */
async function call({ method, id, body }: SecurityExceptionCall): Promise<unknown> {
  let result: ConsoleReply;
  try {
    if (window.prismDesktop) {
      result = await window.prismDesktop.securityExceptions({ method, id, body });
    } else {
      const res = await fetch(`/api/client/security-exceptions${id ? `/${id}` : ""}`, {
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

/** 신청할 수 있는 검사 대상과 내 신청 */
export const loadSecurityExceptions = async () => (await call({ method: "GET" })) as MySecurityExceptions;

export async function sendSecurityException(item_id: number, days: number, reason: string): Promise<void> {
  await call({ method: "POST", body: { item_id, days, reason } });
}

export async function cancelSecurityException(id: number): Promise<void> {
  await call({ method: "DELETE", id });
}
