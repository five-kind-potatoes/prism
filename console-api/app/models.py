from datetime import datetime
from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path
from psycopg import errors
from psycopg.rows import dict_row
from pydantic import BaseModel, Field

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


class Fallbacks(BaseModel):
    task_name: Annotated[str, Field(max_length=100)] = ""  # 비우면 별칭의 기본 순서
    models: Annotated[list[Target], Field(max_length=5)]  # 앞에 있는 것부터 쓴다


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


@router.get("/aliases/{alias}/fallbacks", summary="대체 순서 보기")
def list_fallbacks(alias: AliasName) -> list[Fallbacks]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT f.task_name,
                   json_agg(json_build_object('provider', m.provider, 'model', m.name)
                            ORDER BY f.position) AS models
            FROM model_fallbacks f JOIN models m ON m.id = f.model_id
            WHERE f.alias = %s GROUP BY f.task_name ORDER BY f.task_name
            """,
            (alias,),
        )
        return [Fallbacks(**row) for row in cur]


@router.put("/aliases/{alias}/fallbacks", summary="대체 순서 정하기")
def set_fallbacks(alias: AliasName, body: Fallbacks) -> Fallbacks:
    """원래 모델이 실패하면 models의 앞에서부터 쓴다. 빈 목록을 보내면 지운다.

    task_name을 적으면 그 업무에만 적용하고, 그때 기본 순서는 쓰지 않는다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 같은 별칭을 동시에 바꾸면 순서가 섞이므로 한 명씩 바꾸게 한다
        cur.execute("SELECT 1 FROM model_aliases WHERE alias = %s FOR UPDATE", (alias,))
        if cur.fetchone() is None:
            raise HTTPException(404, "등록되지 않은 별칭입니다")
        cur.execute(
            "DELETE FROM model_fallbacks WHERE alias = %s AND task_name = %s",
            (alias, body.task_name),
        )
        for position, target in enumerate(body.models, start=1):
            try:
                cur.execute(
                    """
                    INSERT INTO model_fallbacks (alias, task_name, position, model_id)
                    SELECT %s, %s, %s, id FROM models WHERE provider = %s AND name = %s
                    """,
                    (alias, body.task_name, position, target.provider, target.model),
                )
            except errors.UniqueViolation as error:
                raise HTTPException(422, "같은 모델이 두 번 있습니다") from error
            if cur.rowcount == 0:
                raise HTTPException(
                    404, f"등록되지 않은 모델입니다: {target.provider}/{target.model}"
                )
    return body
