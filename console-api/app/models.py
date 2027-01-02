from datetime import datetime
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path
from psycopg import errors
from psycopg.rows import dict_row
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from app.auth import require_admin
from app.db import connect

router = APIRouter(dependencies=[Depends(require_admin)], tags=["모델과 별칭"])

AliasName = Annotated[str, Path(max_length=100, pattern=r"^[A-Za-z0-9._-]+$")]


# 토큰 100만 개당 달러. DB의 NUMERIC(12, 6)과 같은 범위만 받는다
Price = Annotated[Decimal, Field(ge=0, max_digits=12, decimal_places=6)]
Rate = Annotated[Decimal, Field(gt=0, max_digits=6, decimal_places=3)]


class NewModel(BaseModel):
    """요금이 틀리면 예산도 틀린다. 그래서 0으로 채우지 않고 꼭 받는다."""

    model_config = ConfigDict(
        extra="forbid",
        json_schema_extra={
            "example": {
                "provider": "openai",
                "model": "gpt-6-luna",
                "input_price": 0.10,
                "cached_price": 0.01,
                "cache_write_price": 0.125,
                "output_price": 0.50,
                "long_over": 272000,
                "long_input_rate": 2,
                "long_output_rate": 1.5,
            }
        },
    )

    # gateway-api의 knownProviders와 같아야 한다. local은 회사 서버에서 실행하는 사내 LLM이다.
    # fake는 노트북과 CI에서만 쓴다
    provider: Literal[
        "openai", "anthropic", "gemini", "local", "fake", "fake-claude", "fake-gemini"
    ]
    model: Annotated[
        str,
        StringConstraints(
            strip_whitespace=True, max_length=100, pattern=r"^[A-Za-z0-9._:/-]+$"
        ),
    ]
    input_price: Price
    cached_price: Price  # 공급사 캐시에서 읽은 입력
    cache_write_price: Price  # 공급사 캐시에 저장한 입력
    output_price: Price
    # 입력이 long_over 토큰을 넘으면 요금에 배수를 곱한다. 그런 요금이 없으면 비운다
    long_over: Annotated[int, Field(gt=0, lt=2**31)] | None = None
    long_input_rate: Rate = Decimal(1)
    long_output_rate: Rate = Decimal(1)


class Model(BaseModel):
    provider: str
    model: str
    is_enabled: bool  # 꺼진 모델은 별칭에 연결할 수 없다
    input_price: Decimal  # 요금은 토큰 100만 개당 달러
    cached_price: Decimal
    cache_write_price: Decimal
    output_price: Decimal
    long_over: int | None
    long_input_rate: Decimal
    long_output_rate: Decimal


class ModelSwitch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    is_enabled: bool


MODEL_COLUMNS = """
    provider, name AS model, is_enabled, input_price, cached_price, cache_write_price,
    output_price, long_over, long_input_rate, long_output_rate
"""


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
    """별칭을 연결할 수 있는 모델이다. 추가하려면 POST /models로 등록한다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(f"SELECT {MODEL_COLUMNS} FROM models ORDER BY provider, name")
        return [Model(**row) for row in cur]


@router.post("/models", status_code=201, summary="모델 등록")
def create_model(body: NewModel) -> Model:
    """꺼진 채로 등록된다. 요금을 확인한 뒤 켜고, 별칭에 연결하면 쓸 수 있다."""
    try:
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                f"""
                INSERT INTO models (provider, name, is_enabled, input_price,
                    cached_price, cache_write_price, output_price, long_over,
                    long_input_rate, long_output_rate)
                VALUES (%(provider)s, %(model)s, false, %(input_price)s,
                    %(cached_price)s, %(cache_write_price)s, %(output_price)s,
                    %(long_over)s, %(long_input_rate)s, %(long_output_rate)s)
                RETURNING {MODEL_COLUMNS}
                """,
                body.model_dump(),
            )
            return Model(**cur.fetchone())
    except errors.UniqueViolation as error:
        raise HTTPException(409, "이미 등록한 모델입니다") from error


@router.patch("/models/{provider}/{model:path}", summary="모델 켜고 끄기")
def switch_model(provider: str, model: str, body: ModelSwitch) -> Model:
    """별칭이나 대체 순서에서 쓰고 있는 모델은 끌 수 없다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 확인하는 사이에 다른 관리자가 별칭을 연결하지 못하게 잠근다
        cur.execute(
            "SELECT id FROM models WHERE provider = %s AND name = %s FOR UPDATE",
            (provider, model),
        )
        row = cur.fetchone()
        if row is None:
            raise HTTPException(404, "등록되지 않은 모델입니다")
        if not body.is_enabled:
            cur.execute(
                """
                SELECT alias FROM model_aliases WHERE model_id = %(id)s
                UNION SELECT alias FROM model_fallbacks WHERE model_id = %(id)s
                ORDER BY alias
                """,
                row,
            )
            if users := [r["alias"] for r in cur]:
                raise HTTPException(
                    409, f"쓰고 있는 별칭이 있어 끌 수 없습니다: {', '.join(users)}"
                )
        cur.execute(
            f"UPDATE models SET is_enabled = %s WHERE id = %s RETURNING {MODEL_COLUMNS}",
            (body.is_enabled, row["id"]),
        )
        return Model(**cur.fetchone())


@router.delete(
    "/models/{provider}/{model:path}", status_code=204, summary="모델 지우기"
)
def delete_model(provider: str, model: str) -> None:
    """요청 기록은 남는다. 별칭이나 대체 순서에서 쓰고 있는 모델은 지우지 않는다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 확인하는 사이에 다른 관리자가 별칭을 연결하지 못하게 잠근다
        cur.execute(
            "SELECT id FROM models WHERE provider = %s AND name = %s FOR UPDATE",
            (provider, model),
        )
        row = cur.fetchone()
        if row is None:
            raise HTTPException(404, "등록되지 않은 모델입니다")
        cur.execute(
            """
            SELECT alias FROM model_aliases WHERE model_id = %(id)s
            UNION SELECT alias FROM model_fallbacks WHERE model_id = %(id)s
            ORDER BY alias
            """,
            row,
        )
        if users := [r["alias"] for r in cur]:
            raise HTTPException(
                409, f"쓰고 있는 별칭이 있어 지울 수 없습니다: {', '.join(users)}"
            )
        cur.execute("DELETE FROM models WHERE id = %(id)s", row)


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
            SELECT %s, id FROM models
            WHERE provider = %s AND name = %s AND is_enabled FOR SHARE
            ON CONFLICT (alias) DO UPDATE
                SET model_id = EXCLUDED.model_id, updated_at = now()
            RETURNING alias, updated_at
            """,
            (alias, body.provider, body.model),
        )
        row = cur.fetchone()
    if row is None:
        raise HTTPException(
            404, "등록되지 않았거나 꺼진 모델입니다. GET /models에서 확인하세요"
        )
    return Alias(**row, provider=body.provider, model=body.model)


@router.delete("/aliases/{alias}", status_code=204, summary="별칭 지우기")
def delete_alias(alias: AliasName) -> None:
    """대체 순서도 함께 지워진다. 요청 기록은 남는다.

    Auto Router가 쓰는 별칭과, 팀 예산, Prism 키, 정책이 쓰는 별칭은 지우지 않는다.
    """
    if alias in ("prism-fast", "prism-smart"):
        raise HTTPException(
            409, "Auto Router가 쓰는 별칭은 지울 수 없습니다. 연결 모델만 바꾸세요"
        )
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT 1 FROM model_aliases WHERE alias = %s FOR UPDATE", (alias,))
        if cur.fetchone() is None:
            raise HTTPException(404, "등록되지 않은 별칭입니다")
        cur.execute(
            """
            SELECT '팀 ' || name AS user_of FROM teams WHERE low_cost_alias = %(a)s
            UNION ALL
            SELECT 'Prism 키 ' || name FROM api_keys
            WHERE %(a)s = ANY(allowed_aliases)
              AND revoked_at IS NULL AND replaced_at IS NULL
            UNION ALL
            SELECT '정책 ' || p.name
            FROM policy_aliases a JOIN policies p ON p.id = a.policy_id
            WHERE a.alias = %(a)s
            """,
            {"a": alias},
        )
        users = [row["user_of"] for row in cur]
        if users:
            raise HTTPException(
                409, f"사용 중이라 지울 수 없습니다: {', '.join(users[:3])}"
            )
        cur.execute("DELETE FROM model_aliases WHERE alias = %s", (alias,))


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
                    SELECT %s, %s, %s, id FROM models
                    WHERE provider = %s AND name = %s AND is_enabled FOR SHARE
                    """,
                    (alias, body.task_name, position, target.provider, target.model),
                )
            except errors.UniqueViolation as error:
                raise HTTPException(422, "같은 모델이 두 번 있습니다") from error
            if cur.rowcount == 0:
                raise HTTPException(
                    404,
                    "등록되지 않았거나 꺼진 모델입니다: "
                    f"{target.provider}/{target.model}",
                )
    return body
