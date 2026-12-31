"""콘솔의 답변 캐시(시맨틱 캐시) 설정. 답변을 찾고 저장하는 일은 gateway-api(cache.go)가 한다.

질문과 답변을 저장하는 기능이라 전체 관리자만 켜고 끈다.
"""

from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path
from psycopg.rows import dict_row
from pydantic import BaseModel, ConfigDict

from app.auth import require_admin
from app.db import connect
from app.teams import EMPLOYEE_SERVICE

router = APIRouter(
    prefix="/cache", dependencies=[Depends(require_admin)], tags=["답변 캐시"]
)

ServiceId = Annotated[int, Path(ge=1, le=2**63 - 1)]

SELECT = """
    SELECT s.id, t.name AS team, s.name, s.cache_on AS is_on,
           (SELECT count(*) FROM answer_cache c WHERE c.service_id = s.id) AS answers,
           count(r.id) AS requests, count(r.cache_saved_usd) AS hits,
           COALESCE(sum(r.cache_saved_usd), 0) AS saved_usd
    FROM services s
    JOIN teams t ON t.id = s.team_id
    LEFT JOIN api_keys k ON k.service_id = s.id
    LEFT JOIN request_logs r ON r.api_key_id = k.id AND r.status_code = 200
         AND r.created_at >= now() - interval '30 days'
    WHERE s.name <> %(employee)s AND (%(id)s::bigint IS NULL OR s.id = %(id)s)
    GROUP BY s.id, t.name
    ORDER BY t.name, s.name
"""


class CachedService(BaseModel):
    """requests, hits, saved_usd는 최근 30일의 값이다."""

    id: int
    team: str
    name: str
    is_on: bool
    answers: int  # 지금 저장한 답변
    requests: int  # 답변을 마친 요청
    hits: int  # 저장한 답변을 보낸 요청
    saved_usd: Decimal  # 다시 쓴 답변을 처음 만들 때 든 비용을 더한 값


class CacheSwitch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    is_on: bool


def find(cur, service_id: int) -> CachedService:
    cur.execute(SELECT, {"employee": EMPLOYEE_SERVICE, "id": service_id})
    if (row := cur.fetchone()) is None:
        raise HTTPException(404, "서비스를 찾을 수 없습니다")
    return CachedService(**row)


@router.get("/services", summary="서비스별 답변 캐시")
def list_cached_services() -> list[CachedService]:
    """직원용 키는 여러 직원이 한 서비스로 묶여 있어 캐시를 쓰지 않는다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(SELECT, {"employee": EMPLOYEE_SERVICE, "id": None})
        return [CachedService(**row) for row in cur]


@router.put("/services/{service_id}", summary="답변 캐시 켜고 끄기")
def switch_cache(service_id: ServiceId, body: CacheSwitch) -> CachedService:
    """다음 요청부터 적용된다. 끄면 저장한 답변도 지운다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        find(cur, service_id)
        cur.execute(
            "UPDATE services SET cache_on = %s WHERE id = %s", (body.is_on, service_id)
        )
        if not body.is_on:
            cur.execute("DELETE FROM answer_cache WHERE service_id = %s", (service_id,))
        return find(cur, service_id)


@router.delete("/services/{service_id}/answers", summary="저장한 답변 비우기")
def clear_cache(service_id: ServiceId) -> CachedService:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        find(cur, service_id)
        cur.execute("DELETE FROM answer_cache WHERE service_id = %s", (service_id,))
        return find(cur, service_id)
