import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { LoginScreen } from "./components/LoginScreen";
import { CURRENT_EMPLOYEE } from "./lib/demoEmployees";
import { loadPrefs } from "./lib/storage";
import "./styles.css";

document.documentElement.dataset.theme = loadPrefs().theme;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {CURRENT_EMPLOYEE ? <App employee={CURRENT_EMPLOYEE} /> : <LoginScreen />}
  </StrictMode>,
);
