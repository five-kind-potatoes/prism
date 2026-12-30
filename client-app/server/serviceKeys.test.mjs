import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEPARTMENT_CHATBOTS } from "../src/lib/chatbots";
import { prismKeyFor } from "./serviceKeys.cjs";

const services = ["general", ...DEPARTMENT_CHATBOTS.map((bot) => bot.id)];

describe("챗봇별 Prism 키", () => {
  it("범용 채팅과 모든 챗봇의 키가 서로 다르고, 테스트용 데이터에 있다", () => {
    const seed = readFileSync(new URL("../../db/dev-seed.sql", import.meta.url), "utf8");
    const keys = services.map((service) => prismKeyFor(service, {}));
    expect(new Set(keys).size).toBe(services.length);
    for (const key of keys) expect(seed).toContain(`'${key}'`);
  });

  it("환경 변수가 있으면 그 키를 쓴다", () => {
    expect(prismKeyFor("hr-leave", { PRISM_KEY_HR_LEAVE: "real" })).toBe("real");
  });

  it("서비스를 알리지 않으면 범용 채팅, 모르는 서비스면 키가 없다", () => {
    expect(prismKeyFor(undefined, {})).toBe(prismKeyFor("general", {}));
    expect(prismKeyFor("없는-챗봇", {})).toBeUndefined();
  });
});
