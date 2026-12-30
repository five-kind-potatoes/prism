import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchAliases } from "./aliases.cjs";

const respond = (body, status = 200) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));

describe("쓸 수 있는 모델 별칭", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("Prism 키로 gateway에 묻고 받은 순서대로 보여준다", async () => {
    respond({ object: "list", data: [{ id: "prism-auto" }, { id: "prism-fast" }] });
    expect(await fetchAliases("http://gateway", "key")).toEqual({ aliases: ["prism-auto", "prism-fast"], status: "ok" });
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe("http://gateway/v1/models");
    expect(options.headers.Authorization).toBe("Bearer key");
  });

  it("별칭이 없으면 empty, 거부되거나 연결하지 못하면 unreachable이다", async () => {
    respond({ object: "list", data: [] });
    expect((await fetchAliases("http://gateway", "key")).status).toBe("empty");
    respond({ error: {} }, 401);
    expect((await fetchAliases("http://gateway", "key")).status).toBe("unreachable");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("연결 실패"); }));
    expect((await fetchAliases("http://gateway", "key")).status).toBe("unreachable");
  });
});
