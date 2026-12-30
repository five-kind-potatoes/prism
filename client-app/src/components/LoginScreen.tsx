import { type FormEvent, useEffect, useState } from "react";
import { APP_NAME } from "../lib/brand";
import { COMPANY_LOGIN_URL, loadLoginMethods, login } from "../lib/session";
import { CompanyLogo } from "./CompanyLogo";

export function LoginScreen({ notice = "" }: { notice?: string }) {
  const [id, setId] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState(notice);
  const [isSending, setIsSending] = useState(false);
  const [methods, setMethods] = useState<{ password: boolean; company: boolean } | null>(null);
  useEffect(() => {
    void loadLoginMethods().then(setMethods);
  }, []);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setIsSending(true);
    const failure = await login(id, password);
    if (failure === undefined) return; // 페이지를 새로 여는 중이다
    setError(failure);
    setPassword("");
    setIsSending(false);
  };

  return (
    <main className="login-screen">
      <form className="login-card" onSubmit={handleSubmit}>
        <span className="brand-icon login-logo">
          <CompanyLogo size={28} />
        </span>
        <h1>{APP_NAME}</h1>
        <p>{methods && !methods.password && !methods.company ? "아직 로그인을 켜지 않았습니다. 전체 관리자에게 문의하세요" : "회사 계정으로 로그인하세요"}</p>
        {methods?.password && (
          <>
            <label htmlFor="employee-id">아이디(사번)</label>
            <input
              id="employee-id"
              value={id}
              onChange={(e) => setId(e.target.value)}
              placeholder="예: emp-000"
              maxLength={100}
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
              aria-describedby="login-error"
            />
            <label htmlFor="password">비밀번호</label>
            <input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              maxLength={200}
              autoComplete="current-password"
              aria-describedby="login-error"
            />
          </>
        )}
        <span id="login-error" className="login-error" role="alert">
          {error}
        </span>
        {methods?.password && (
          <button type="submit" disabled={!id.trim() || !password || isSending}>
            로그인
          </button>
        )}
        {methods?.company && (
          <a className={methods.password ? "company-login" : "company-login main"} href={COMPANY_LOGIN_URL}>
            회사 계정으로 로그인
          </a>
        )}
      </form>
    </main>
  );
}
