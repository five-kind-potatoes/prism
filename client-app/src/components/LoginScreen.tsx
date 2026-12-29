import { type FormEvent, useState } from "react";
import { APP_NAME } from "../lib/brand";
import { login } from "../lib/demoEmployees";
import { CompanyLogo } from "./CompanyLogo";

export function LoginScreen() {
  const [id, setId] = useState("");
  const [failed, setFailed] = useState(false);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFailed(!login(id));
  };

  return (
    <main className="login-screen">
      <form className="login-card" onSubmit={handleSubmit}>
        <span className="brand-icon login-logo">
          <CompanyLogo size={28} />
        </span>
        <h1>{APP_NAME}</h1>
        <p>사번으로 로그인하세요</p>
        <label htmlFor="employee-id">사번</label>
        <input
          id="employee-id"
          value={id}
          onChange={(e) => {
            setId(e.target.value);
            setFailed(false);
          }}
          placeholder="예: emp-000"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          autoFocus
          aria-invalid={failed}
          aria-describedby="login-error"
        />
        <span id="login-error" className="login-error" role="alert">
          {failed && "등록되지 않은 사번입니다. 다시 확인해 주세요."}
        </span>
        <button type="submit" disabled={!id.trim()}>
          로그인
        </button>
      </form>
    </main>
  );
}
