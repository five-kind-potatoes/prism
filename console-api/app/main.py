import os

import psycopg
from fastapi import FastAPI, HTTPException

from app.budget_requests_api import router as budget_requests_router
from app.budgets_api import router as budgets_router
from app.high_tier_requests_api import router as high_tier_requests_router

app = FastAPI(title="Prism console API")
app.include_router(budgets_router)
app.include_router(budget_requests_router)
app.include_router(high_tier_requests_router)


@app.get("/health")
def health():
    """서버가 켜져 있는지 확인한다. AWS의 health check가 이 주소로 접속한다."""
    return {"status": "ok", "service": "console-api"}


@app.get("/health/db")
def health_db():
    """DB에 연결되는지 확인한다."""
    try:
        with psycopg.connect(os.environ["DATABASE_URL"], connect_timeout=3) as conn:
            conn.execute("SELECT 1")
    except (KeyError, psycopg.Error) as error:
        raise HTTPException(status_code=503, detail="DB에 연결할 수 없습니다") from error
    return {"status": "ok"}
