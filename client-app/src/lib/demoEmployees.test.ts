import { describe, expect, it } from "vitest";
import { DEMO_EMPLOYEES, findEmployee } from "./demoEmployees";

describe("시연용 직원", () => {
  it("직원마다 ID가 다르다", () => {
    expect(new Set(DEMO_EMPLOYEES.map((e) => e.id)).size).toBe(DEMO_EMPLOYEES.length);
  });

  it("사번으로 직원을 찾고, 없는 사번이면 로그인시키지 않는다", () => {
    expect(findEmployee(DEMO_EMPLOYEES[1].id)).toBe(DEMO_EMPLOYEES[1]);
    expect(findEmployee(" EMP-022 ")?.id).toBe("emp-022");
    expect(findEmployee("없는-직원")).toBeNull();
    expect(findEmployee("")).toBeNull();
    expect(findEmployee(null)).toBeNull();
  });
});
