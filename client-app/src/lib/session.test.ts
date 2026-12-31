import { expect, it } from "vitest";
import { usageLabel } from "./session";

it("쓴 금액과 남은 한도를 보여 주고, 보일 것이 없으면 비워 둔다", () => {
  expect(usageLabel({ used_usd: "1.5", limit_usd: "10.000000" })).toBe("$1.50 사용 · $8.50 남음");
  expect(usageLabel({ used_usd: "10.2", limit_usd: "10" })).toContain("$0.00 남음");
  expect(usageLabel({ used_usd: "1.5", limit_usd: null })).toBe("$1.50 사용");
  expect(usageLabel({ used_usd: "0", limit_usd: null })).toBe("");
  expect(usageLabel(null)).toBe("");
});
