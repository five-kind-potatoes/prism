from datetime import datetime
from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path
from psycopg.rows import dict_row
from pydantic import BaseModel

from app.auth import require_admin
from app.db import connect

router = APIRouter(dependencies=[Depends(require_admin)], tags=["모델과 별칭"])

AliasName = Annotated[str, Path(max_length=100, pattern=r"^[A-Za-z0-9._-]+$")]


class Model(BaseModel):
    provider: str
    model: str
    input_price: Decimal  # 요금은 토큰 100만 개당 달러
    output_price: Decimal


class Target(BaseModel):
    provider: str
    model: str


class Alias(Target):
    alias: str
    updated_at: datetime


@router.get("/models", summary="모델과 요금 목록")
def list_models() -> list[Model]:
    """별칭을 연결할 수 있는 모델이다. 추가하려면 db/migrations에 SQL 파일을 넣는다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT provider, name AS model, input_price, output_price
            FROM models ORDER BY provider, name
            """
        )
        return [Model(**row) for row in cur]


@router.get("/aliases", summary="별칭 목록")
def list_aliases() -> list[Alias]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT a.alias, m.provider, m.name AS model, a.updated_at
            FROM model_aliases a JOIN models m ON m.id = a.model_id
            ORDER BY a.alias
            """
        )
        return [Alias(**row) for row in cur]


@router.put("/aliases/{alias}", summary="별칭을 만들거나 다른 모델로 옮기기")
def set_alias(alias: AliasName, body: Target) -> Alias:
    """바꾼 설정은 다음 요청부터 바로 적용된다. 이 별칭을 쓰는 모든 서비스에 영향을 준다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            INSERT INTO model_aliases (alias, model_id)
            SELECT %s, id FROM models WHERE provider = %s AND name = %s
            ON CONFLICT (alias) DO UPDATE
                SET model_id = EXCLUDED.model_id, updated_at = now()
            RETURNING alias, updated_at
            """,
            (alias, body.provider, body.model),
        )
        row = cur.fetchone()
    if row is None:
        raise HTTPException(404, "등록되지 않은 모델입니다. GET /models에서 확인하세요")
    return Alias(**row, provider=body.provider, model=body.model)
