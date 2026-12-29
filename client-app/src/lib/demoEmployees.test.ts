import { describe, expect, it } from "vitest";
import { DEMO_EMPLOYEES, findEmployee } from "./demoEmployees";

describe("시연용 직원", () => {
  it("직원마다 ID가 다르다", () => {
    expect(new Set(DEMO_EMPLOYEES.map((e) => e.id)).size).toBe(DEMO_EMPLOYEES.length);
  });

  it("고른 직원을 찾고, 없는 ID면 첫 직원을 쓴다", () => {
    expect(findEmployee(DEMO_EMPLOYEES[1].id)).toBe(DEMO_EMPLOYEES[1]);
    expect(findEmployee("없는-직원")).toBe(DEMO_EMPLOYEES[0]);
    expect(findEmployee(null)).toBe(DEMO_EMPLOYEES[0]);
  });
});
