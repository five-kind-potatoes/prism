import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { BudgetPage } from './BudgetPage'
import './style.css'
import { LOGINS } from './tempLogin'

function App() {
  const [login, setLogin] = useState(LOGINS[0])
  return (
    <div className="layout">
      <aside>
        <div className="logo">Prism</div>
        <span className="tag">관리자 콘솔</span>
        <nav>
          <a href="/" aria-current="page">
            예산
          </a>
        </nav>
        <label className="login">
          임시 로그인
          <select value={login.id} onChange={(event) => setLogin(LOGINS.find((l) => l.id === Number(event.target.value))!)}>
            {LOGINS.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
      </aside>
      <main>
        <header>
          <h1>예산</h1>
          <span className="muted small">가짜 자료</span>
        </header>
        <div className="content">
          <BudgetPage key={login.id} login={login} />
        </div>
      </main>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
