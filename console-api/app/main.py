import logging

import psycopg
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from app import (
    accounts,
    auto_router,
    budget_import,
    budget_move,
    budget_requests,
    company,
    company_login,
    employee_limits,
    exports,
    guardrails,
    limits,
    login,
    mcp,
    mcp_oauth,
    model_trial,
    models,
    org_import,
    policies,
    providers,
    requests,
    roster,
    security,
    security_exceptions,
    security_stats,
    services,
    stats,
    teams,
    tool_login,
)
from app.auth import save_action_result
from app.db import connect

app = FastAPI(title="Prism console API")
app.middleware("http")(save_action_result)
app.include_router(login.router)
app.include_router(company_login.router)
app.include_router(company_login.settings_router)
app.include_router(accounts.router)
app.include_router(roster.router)
app.include_router(accounts.positions_router)
app.include_router(accounts.actions_router)
app.include_router(teams.router)
app.include_router(org_import.router)
app.include_router(budget_import.router)
app.include_router(budget_move.router)
app.include_router(teams.keys_router)
app.include_router(tool_login.router)
app.include_router(tool_login.team_router)
app.include_router(limits.router)
app.include_router(services.router)
app.include_router(employee_limits.router)
app.include_router(budget_requests.my_router)
app.include_router(budget_requests.router)
app.include_router(models.router)
app.include_router(auto_router.router)
app.include_router(mcp.router)
app.include_router(mcp_oauth.my_router)
app.include_router(providers.router)
app.include_router(guardrails.router)
app.include_router(policies.router)
app.include_router(model_trial.router)
app.include_router(company.router)
app.include_router(company.team_router)
app.include_router(company.my_router)
app.include_router(security.router)
app.include_router(security_exceptions.my_router)
app.include_router(security_exceptions.router)
app.include_router(requests.router)
app.include_router(stats.router)
app.include_router(security_stats.router)
app.include_router(exports.router)


@app.exception_handler(psycopg.OperationalError)
def db_unavailable(request: Request, error: psycopg.OperationalError):
    """DB에 연결할 수 없으면 어느 주소에서든 503을 보낸다."""
    logging.getLogger("uvicorn.error").error("DB 연결 실패: %s", error)
    return JSONResponse({"detail": "DB에 연결할 수 없습니다"}, status_code=503)


@app.get("/health", tags=["상태 확인"])
def health():
    """서버가 켜져 있는지 확인한다. AWS의 health check가 이 주소로 접속한다."""
    return {"status": "ok", "service": "console-api"}


@app.get("/health/db", tags=["상태 확인"])
def health_db():
    """DB에 연결되는지 확인한다."""
    with connect() as conn:
        conn.execute("SELECT 1")
    return {"status": "ok"}
