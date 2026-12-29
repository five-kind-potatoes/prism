// 시연용 로그인. 사번만 확인하고 비밀번호는 묻지 않으므로 본인인지는 알 수 없다.
// 회사 로그인이 생기면 이 파일을 지우고, 직원 ID는 앱 서버가 로그인 정보에서 꺼내 넣는다.
// 지금은 브라우저가 보낸 ID를 그대로 믿으므로 통계에만 쓸 수 있다.
export interface DemoEmployee {
  id: string;
  name: string;
  team: string;
}

export const DEMO_EMPLOYEES: DemoEmployee[] = [
  { id: "emp-014", name: "김개발", team: "개발팀" },
  { id: "emp-022", name: "이개발", team: "개발팀" },
  { id: "emp-027", name: "박마케팅", team: "마케팅팀" },
];

const EMPLOYEE_KEY = "prism.client.employee.v1";

export function findEmployee(id: string | null): DemoEmployee | null {
  const wanted = id?.trim().toLowerCase();
  return DEMO_EMPLOYEES.find((e) => e.id === wanted) ?? null;
}

function readEmployee(): DemoEmployee | null {
  try {
    return findEmployee(localStorage.getItem(EMPLOYEE_KEY));
  } catch {
    return null;
  }
}

/** 로그인하지 않았으면 null. 페이지가 열려 있는 동안 바뀌지 않아, 다른 탭에서 직원을 바꿔도 이 탭의 대화가 섞이지 않는다 */
export const CURRENT_EMPLOYEE = readEmployee();

/** 등록된 사번이면 로그인하고 true를 돌려준다. 앞사람의 대화가 화면에 남지 않도록 페이지를 새로 연다 */
export function login(id: string): boolean {
  const employee = findEmployee(id);
  if (!employee) return false;
  localStorage.setItem(EMPLOYEE_KEY, employee.id);
  location.reload();
  return true;
}

export function logout(): void {
  localStorage.removeItem(EMPLOYEE_KEY);
  location.reload();
}
