from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from psycopg.rows import dict_row
from pydantic import BaseModel, SecretStr

from app import crypto
from app.auth import require_admin
from app.db import connect

router = APIRouter(
    prefix="/providers", dependencies=[Depends(require_admin)], tags=["공급사 키"]
)

ProviderName = Literal["openai", "anthropic", "gemini"]


class NewProviderKey(BaseModel):
    key: SecretStr  # 실수로 로그에 찍혀도 원문이 보이지 않는다


class ProviderKey(BaseModel):
    provider: str
    updated_at: datetime


@router.get("", summary="키가 등록된 공급사 목록")
def list_provider_keys() -> list[ProviderKey]:
    """키 원문은 등록한 뒤 다시 볼 수 없다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT provider, updated_at FROM provider_keys ORDER BY provider")
        return [ProviderKey(**row) for row in cur]


@router.put("/{provider}/key", summary="공급사 키 등록")
def set_provider_key(provider: ProviderName, body: NewProviderKey) -> ProviderKey:
    """암호화해 저장하고, 다음 요청부터 바로 쓴다. 이미 있으면 새 키로 바꾼다."""
    key = body.key.get_secret_value().strip()
    # 헤더에 넣을 수 없는 글자는 복사하다 잘못 들어간 것이다. 오류에 키를 담지 않는다
    if not 1 <= len(key) <= 500 or not all("!" <= c <= "~" for c in key):
        raise HTTPException(422, "키에는 빈칸 없이 영문자, 숫자, 기호만 쓸 수 있습니다")
    if crypto.box is None:
        raise HTTPException(
            503, "마스터 키가 없습니다. .env에 PROVIDER_KEY_SECRET을 넣으세요"
        )
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            INSERT INTO provider_keys (provider, encrypted_key) VALUES (%s, %s)
            ON CONFLICT (provider) DO UPDATE
                SET encrypted_key = EXCLUDED.encrypted_key, updated_at = now()
            RETURNING provider, updated_at
            """,
            (provider, crypto.seal_key(crypto.box, provider, key)),
        )
        return ProviderKey(**cur.fetchone())
