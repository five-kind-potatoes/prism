"""학습용 보안 로그. 켜고 끄기, 모인 수 보기, 내려받기, 지우기.

저장과 확인은 gateway-api(security_training.go)가 한다. 질문 원문은 여기서 보여주지 않는다.
"""

import json
from collections.abc import Iterator
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from psycopg.rows import dict_row
from pydantic import BaseModel, Field

from app import crypto
from app.auth import require_admin
from app.db import connect

router = APIRouter(
    prefix="/security/training",
    dependencies=[Depends(require_admin)],
    tags=["학습용 보안 로그"],
)

PAGE = 500  # 한 번에 읽는 줄. 모두 메모리에 올리지 않는다


class Settings(BaseModel):
    is_on: bool
    keep_days: int = Field(ge=1, le=7)  # 질문 원문을 두는 최대 기간


class Training(Settings):
    waiting: int  # 사내 AI의 확인을 기다리는 원문
    ready: int  # 확인이 끝난 학습용 문장
    has_internal: bool  # 사내 AI가 등록되어 있는지. 없으면 켜도 모으지 않는다


def _read(cur) -> Training:
    cur.execute(
        """
        SELECT is_on, keep_days,
               (SELECT count(*) FROM security_training_raws) AS waiting,
               (SELECT count(*) FROM security_training_logs) AS ready,
               EXISTS (
                   SELECT 1 FROM model_aliases a JOIN models m ON m.id = a.model_id
                   WHERE a.alias = 'prism-local' AND m.provider = 'local'
                     AND m.is_enabled
               ) AS has_internal
        FROM security_training_settings
        """
    )
    return Training(**cur.fetchone())


@router.get("", summary="학습용 보안 로그 상태")
def get_training() -> Training:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        return _read(cur)


@router.put("", summary="학습용 보안 로그 설정 바꾸기")
def set_training(body: Settings) -> Training:
    """게이트웨이가 10초마다 읽는다. 꺼도 이미 모은 문장은 남는다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "UPDATE security_training_settings"
            " SET is_on = %s, keep_days = %s, updated_at = now()",
            (body.is_on, body.keep_days),
        )
        return _read(cur)


@router.delete("", status_code=204, summary="학습용 보안 로그 모두 지우기")
def delete_training() -> None:
    """확인을 기다리는 원문도 함께 지운다."""
    with connect() as conn:
        conn.execute("DELETE FROM security_training_raws")
        conn.execute("DELETE FROM security_training_logs")


# 누가 받아 갔는지 작업 기록에 남도록 GET이 아니라 POST로 받는다
@router.post("/download", summary="학습용 보안 로그 내려받기")
def download_training() -> StreamingResponse:
    """한 줄에 문장 하나인 JSONL 파일. 개인정보는 가짜 값으로 바뀌어 있다."""
    with connect() as conn:
        last = conn.execute(
            "SELECT created_at, id, sealed_sample FROM security_training_logs"
            " ORDER BY created_at DESC, id DESC LIMIT 1"
        ).fetchone()
    if last is None:
        raise HTTPException(404, "내려받을 문장이 없습니다")
    try:  # 파일을 보내기 시작하면 오류를 알릴 수 없어 먼저 풀어 본다
        _open(last[1], last[2])
    except crypto.CannotOpen:
        raise HTTPException(
            503, "저장된 문장을 풀 수 없습니다. 마스터 키를 확인하세요"
        ) from None
    return StreamingResponse(
        _lines(last[0], last[1]), media_type="application/x-ndjson"
    )


def _open(log_id, sealed: bytes) -> dict:
    return json.loads(crypto.open_key(crypto.box, f"training:{log_id}", sealed))


def _lines(last_at: datetime, last_id) -> Iterator[str]:
    after = None
    while True:
        # 내려받는 쪽이 느려도 DB 연결을 잡고 있지 않게 나눠서 읽는다
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT * FROM security_training_logs
                WHERE (created_at, id) <= (%s, %s)
                  AND (%s::uuid IS NULL OR (created_at, id) > (%s, %s))
                ORDER BY created_at, id LIMIT %s
                """,
                (
                    last_at,
                    last_id,
                    after and after[1],
                    *(after or (None, None)),
                    PAGE,
                ),
            )
            rows = cur.fetchall()
        for row in rows:
            try:
                sample = _open(row["id"], row["sealed_sample"])
            except crypto.CannotOpen:
                continue  # 마스터 키를 바꾸기 전에 저장한 것
            line = {
                **sample,
                "is_confidential": row["is_confidential"],
                "confidential_score": row["confidential_score"],
                "result": row["result"],
                "source": row["source"],
                "checked_by": row["checked_by"],
                "created_at": row["created_at"].isoformat(),
            }
            yield json.dumps(line, ensure_ascii=False) + "\n"
        if len(rows) < PAGE:
            return
        after = (rows[-1]["created_at"], rows[-1]["id"])
