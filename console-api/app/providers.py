import os
import re
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from psycopg.rows import dict_row
from pydantic import BaseModel, ConfigDict, SecretStr, StringConstraints

from app import crypto
from app.auth import require_admin
from app.db import connect

router = APIRouter(
    prefix="/providers", dependencies=[Depends(require_admin)], tags=["공급사"]
)

Name = Annotated[str, StringConstraints(pattern=r"^[a-z0-9][a-z0-9-]{0,49}$")]

# 마지막 칸이 글자로 시작해야 하므로 IP 주소는 맞지 않는다. 포트, 아이디, 물음표도 받지 않는다
PUBLIC_URL = re.compile(
    r"https://([a-z0-9-]+\.)+[a-z][a-z0-9-]*(/[A-Za-z0-9._~-]+)*", re.ASCII
)
FAKE_LLM_URL = os.environ.get("FAKE_LLM_URL", "")


class NewProviderKey(BaseModel):
    key: SecretStr  # 실수로 로그에 찍혀도 원문이 보이지 않는다


class NewProvider(NewProviderKey):
    model_config = ConfigDict(
        extra="forbid",
        json_schema_extra={
            "example": {
                "name": "mistral",
                "base_url": "https://api.mistral.ai/v1",
                "key": "공급사에서 받은 키",
            }
        },
    )

    name: Name
    base_url: Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)]


class Provider(BaseModel):
    provider: str
    base_url: str | None  # 처음부터 있는 openai와 anthropic은 비어 있다
    updated_at: datetime | None  # 키를 등록한 시각. 키가 없으면 비어 있다


PROVIDERS = """
    SELECT p.name AS provider, p.base_url, k.updated_at
    FROM providers p LEFT JOIN provider_keys k ON k.provider = p.name
"""


def seal(provider: str, secret: SecretStr) -> bytes:
    key = secret.get_secret_value().strip()
    # 헤더에 넣을 수 없는 글자는 복사하다 잘못 들어간 것이다. 오류에 키를 담지 않는다
    if not 1 <= len(key) <= 500 or not all("!" <= c <= "~" for c in key):
        raise HTTPException(422, "키에는 빈칸 없이 영문자, 숫자, 기호만 쓸 수 있습니다")
    if crypto.box is None:
        raise HTTPException(
            503, "마스터 키가 없습니다. .env에 PROVIDER_KEY_SECRET을 넣으세요"
        )
    return crypto.seal_key(crypto.box, provider, key)


def check_url(url: str) -> str:
    """질문과 키가 나갈 주소다. gateway-api는 연결할 때 내부망 IP인지도 확인한다."""
    url = url.rstrip("/")
    if url.endswith("/chat/completions"):
        raise HTTPException(422, "주소에서 끝의 /chat/completions를 빼고 입력하세요")
    if not PUBLIC_URL.fullmatch(url) and not (FAKE_LLM_URL and url == FAKE_LLM_URL):
        raise HTTPException(
            422,
            "https://로 시작하는 공개 주소를 입력하세요. IP와 포트는 쓸 수 없습니다",
        )
    return url


@router.get("", summary="공급사 목록")
def list_providers() -> list[Provider]:
    """키 원문은 등록한 뒤 다시 볼 수 없다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(PROVIDERS + "ORDER BY p.base_url IS NOT NULL, p.created_at, p.name")
        return [Provider(**row) for row in cur]


@router.post("", status_code=201, summary="공급사 추가")
def create_provider(body: NewProvider) -> Provider:
    """OpenAI와 같은 형식으로 답하는 공급사만 쓸 수 있다.

    질문이 이 주소로 나가므로 잘 확인한다. 주소는 등록한 뒤 바꿀 수 없다.
    """
    if body.name in ("fake", "fake-claude"):
        raise HTTPException(422, "시험용으로 쓰는 이름입니다")
    url, sealed = check_url(body.base_url), seal(body.name, body.key)
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            INSERT INTO providers (name, base_url) VALUES (%s, %s)
            ON CONFLICT DO NOTHING
            """,
            (body.name, url),
        )
        if cur.rowcount == 0:
            raise HTTPException(409, "같은 이름의 공급사가 이미 있습니다")
        cur.execute(
            "INSERT INTO provider_keys (provider, encrypted_key) VALUES (%s, %s)",
            (body.name, sealed),
        )
        cur.execute(PROVIDERS + "WHERE p.name = %s", (body.name,))
        return Provider(**cur.fetchone())


@router.put("/{provider}/key", summary="공급사 키 등록")
def set_provider_key(provider: str, body: NewProviderKey) -> Provider:
    """암호화해 저장하고, 다음 요청부터 바로 쓴다. 이미 있으면 새 키로 바꾼다."""
    sealed = seal(provider, body.key)
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            INSERT INTO provider_keys (provider, encrypted_key)
            SELECT name, %s FROM providers WHERE name = %s FOR SHARE
            ON CONFLICT (provider) DO UPDATE
                SET encrypted_key = EXCLUDED.encrypted_key, updated_at = now()
            """,
            (sealed, provider),
        )
        if cur.rowcount == 0:
            raise HTTPException(404, "등록되지 않은 공급사입니다")
        cur.execute(PROVIDERS + "WHERE p.name = %s", (provider,))
        return Provider(**cur.fetchone())


@router.delete("/{provider}", summary="추가한 공급사 지우기")
def delete_provider(provider: str) -> Provider:
    """키도 함께 지운다. 모델을 등록한 공급사와 처음부터 있는 공급사는 지울 수 없다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 확인하는 사이에 다른 관리자가 모델을 등록하지 못하게 잠근다
        cur.execute("SELECT 1 FROM providers WHERE name = %s FOR UPDATE", (provider,))
        if cur.fetchone() is None:
            raise HTTPException(404, "등록되지 않은 공급사입니다")
        cur.execute(PROVIDERS + "WHERE p.name = %s", (provider,))
        found = Provider(**cur.fetchone())
        if found.base_url is None:
            raise HTTPException(409, "처음부터 있는 공급사는 지울 수 없습니다")
        cur.execute("SELECT 1 FROM models WHERE provider = %s LIMIT 1", (provider,))
        if cur.fetchone():
            raise HTTPException(409, "모델을 등록한 공급사는 지울 수 없습니다")
        cur.execute("DELETE FROM provider_keys WHERE provider = %s", (provider,))
        cur.execute("DELETE FROM providers WHERE name = %s", (provider,))
        return found
