import hashlib
import secrets
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Response
from psycopg import errors
from psycopg.rows import dict_row
from pydantic import BaseModel, StringConstraints

from app.auth import require_admin
from app.db import connect

# 이 파일의 모든 주소는 관리자만 쓸 수 있다
router = APIRouter(prefix="/teams", dependencies=[Depends(require_admin)])

Name = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, min_length=1, max_length=100, pattern=r"^[^\x00-\x1f]+$"
    ),
]
TeamId = Annotated[int, Path(ge=1, le=2**63 - 1)]


class NewTeam(BaseModel):
    name: Name


class Team(BaseModel):
    id: int
    name: str
    created_at: datetime


class NewKey(BaseModel):
    name: Name  # 키를 쓸 서비스 이름


class Key(BaseModel):
    id: int
    name: str
    key_prefix: str
    created_at: datetime


class IssuedKey(Key):
    key: str  # 키 원문. 발급할 때 한 번만 보낸다


@router.post("", status_code=201, tags=["팀"], summary="팀 등록")
def create_team(body: NewTeam) -> Team:
    try:
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "INSERT INTO teams (name) VALUES (%s) RETURNING id, name, created_at",
                (body.name,),
            )
            return Team(**cur.fetchone())
    except errors.UniqueViolation as error:
        raise HTTPException(409, "같은 이름의 팀이 이미 있습니다") from error


@router.get("", tags=["팀"], summary="팀 목록")
def list_teams() -> list[Team]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT id, name, created_at FROM teams ORDER BY id")
        return [Team(**row) for row in cur]


@router.post("/{team_id}/keys", status_code=201, tags=["Prism 키"], summary="키 발급")
def issue_key(team_id: TeamId, body: NewKey, response: Response) -> IssuedKey:
    """키 원문은 이 응답에서만 볼 수 있다. 잃어버리면 새로 발급해야 한다."""
    key = "prism-" + secrets.token_urlsafe(32)
    key_hash = hashlib.sha256(key.encode()).digest()
    try:
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                INSERT INTO api_keys (team_id, name, key_prefix, key_hash)
                VALUES (%s, %s, %s, %s)
                RETURNING id, name, key_prefix, created_at
                """,
                (team_id, body.name, key[:12], key_hash),
            )
            row = cur.fetchone()
    except errors.ForeignKeyViolation as error:
        raise HTTPException(404, "팀을 찾을 수 없습니다") from error
    except errors.UniqueViolation as error:
        raise HTTPException(409, "이 팀에 같은 이름의 키가 이미 있습니다") from error
    # 브라우저나 중간 서버가 키 원문을 저장하지 않게 한다
    response.headers["Cache-Control"] = "no-store"
    return IssuedKey(**row, key=key)


@router.get("/{team_id}/keys", tags=["Prism 키"], summary="키 목록")
def list_keys(team_id: TeamId) -> list[Key]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT 1 FROM teams WHERE id = %s", (team_id,))
        if cur.fetchone() is None:
            raise HTTPException(404, "팀을 찾을 수 없습니다")
        cur.execute(
            """
            SELECT id, name, key_prefix, created_at
            FROM api_keys WHERE team_id = %s ORDER BY id
            """,
            (team_id,),
        )
        return [Key(**row) for row in cur]
