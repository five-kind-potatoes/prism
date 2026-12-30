import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { LoginScreen } from "./components/LoginScreen";
import { loadEmployee, takeLoginError } from "./lib/session";
import { loadPrefs } from "./lib/storage";
import "./styles.css";

document.documentElement.dataset.theme = loadPrefs().theme;

const loginError = takeLoginError();
const root = createRoot(document.getElementById("root")!);

loadEmployee().then(
  (employee) =>
    root.render(
      <StrictMode>{employee ? <App employee={employee} /> : <LoginScreen notice={loginError} />}</StrictMode>,
    ),
  () =>
    root.render(
      <LoginScreen notice="서버에 연결하지 못했습니다. 잠시 후 새로고침해 주세요." />,
    ),
);
