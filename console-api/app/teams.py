import hashlib
import secrets
from datetime import datetime
from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Response
from psycopg import errors
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import BaseModel, Field, StringConstraints

from app.auth import require_admin
from app.db import connect

# 이 파일의 모든 주소는 관리자만 쓸 수 있다
router = APIRouter(prefix="/teams", dependencies=[Depends(require_admin)])
keys_router = APIRouter(
    prefix="/keys", dependencies=[Depends(require_admin)], tags=["Prism 키"]
)

Name = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, min_length=1, max_length=100, pattern=r"^[^\x00-\x1f]+$"
    ),
]
TeamId = Annotated[int, Path(ge=1, le=2**63 - 1)]
KeyId = Annotated[int, Path(ge=1, le=2**63 - 1)]
ExpiresInDays = Annotated[int, Field(ge=1, le=3650)]


class NewTeam(BaseModel):
    name: Name


class Team(BaseModel):
    id: int
    name: str
    monthly_budget_usd: Decimal
    on_limit: str  # 예산을 넘을 때: block, downgrade, notify
    low_cost_alias: str | None
    requests_per_minute: int
    tokens_per_minute: int
    created_at: datetime


class NewKey(BaseModel):
    name: Name  # 키를 쓸 서비스 이름
    expires_in_days: ExpiresInDays = 90
    # 쓸 수 있는 별칭. 적지 않으면 모든 별칭을 쓸 수 있다
    allowed_aliases: Annotated[list[str], Field(min_length=1)] | None = None


class Rotation(BaseModel):
    overlap_hours: Annotated[int, Field(ge=0, le=168)] = 24  # 이전 키도 쓰는 시간
    expires_in_days: ExpiresInDays = 90  # 새 키의 만료일


class Key(BaseModel):
    id: int
    name: str
    key_prefix: str
    status: str  # 사용 중, 교체됨(만료 전까지 동작), 만료됨, 폐기됨
    allowed_aliases: list[str] | None
    requests_per_minute: int
    tokens_per_minute: int
    expires_at: datetime | None
    created_at: datetime


class TeamKey(Key):
    team_id: int
    team: str
    replaced_at: datetime | None
    revoked_at: datetime | None


class IssuedKey(Key):
    key: str  # 키 원문. 발급할 때 한 번만 보낸다


TEAM_COLUMNS = SQL(
    """
    id, name, monthly_budget_usd, on_limit, low_cost_alias,
    requests_per_minute, tokens_per_minute, created_at
    """
)

KEY_COLUMNS = SQL(
    """
    id, name, key_prefix, allowed_aliases, requests_per_minute, tokens_per_minute,
    expires_at, created_at,
    CASE WHEN revoked_at IS NOT NULL THEN '폐기됨'
         WHEN expires_at <= now() THEN '만료됨'
         WHEN replaced_at IS NOT NULL THEN '교체됨'
         ELSE '사용 중' END AS status
    """
)


def insert_key(cur, team_id: int, name: str, days: int, aliases: list[str] | None):
    """새 키를 만들어 해시만 저장하고, 원문은 돌려주기만 한다."""
    key = "prism-" + secrets.token_urlsafe(32)
    cur.execute(
        SQL(
            """
            INSERT INTO api_keys
                (team_id, name, key_prefix, key_hash, expires_at, allowed_aliases)
            VALUES (%s, %s, %s, %s, now() + make_interval(days => %s), %s)
            RETURNING {}
            """
        ).format(KEY_COLUMNS),
        (
            team_id,
            name,
            key[:12],
            hashlib.sha256(key.encode()).digest(),
            days,
            aliases,
        ),
    )
    return IssuedKey(**cur.fetchone(), key=key)


@router.post("", status_code=201, tags=["팀"], summary="팀 등록")
def create_team(body: NewTeam) -> Team:
    try:
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                SQL("INSERT INTO teams (name) VALUES (%s) RETURNING {}").format(
                    TEAM_COLUMNS
                ),
                (body.name,),
            )
            return Team(**cur.fetchone())
    except errors.UniqueViolation as error:
        raise HTTPException(409, "같은 이름의 팀이 이미 있습니다") from error


@router.get("", tags=["팀"], summary="팀 목록")
def list_teams() -> list[Team]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(SQL("SELECT {} FROM teams ORDER BY id").format(TEAM_COLUMNS))
        return [Team(**row) for row in cur]


@router.post("/{team_id}/keys", status_code=201, tags=["Prism 키"], summary="키 발급")
def issue_key(team_id: TeamId, body: NewKey, response: Response) -> IssuedKey:
    """키 원문은 이 응답에서만 볼 수 있다. 잃어버리면 새로 발급해야 한다."""
    aliases = sorted(set(body.allowed_aliases)) if body.allowed_aliases else None
    try:
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            if aliases:
                cur.execute(
                    "SELECT alias FROM model_aliases WHERE alias = ANY(%s)", (aliases,)
                )
                known = {row["alias"] for row in cur}
                if unknown := [a for a in aliases if a not in known]:
                    raise HTTPException(
                        422, f"등록되지 않은 별칭입니다: {', '.join(unknown)}"
                    )
            issued = insert_key(cur, team_id, body.name, body.expires_in_days, aliases)
    except errors.ForeignKeyViolation as error:
        raise HTTPException(404, "팀을 찾을 수 없습니다") from error
    except errors.UniqueViolation as error:
        raise HTTPException(409, "이 팀에 같은 이름의 키가 이미 있습니다") from error
    # 브라우저나 중간 서버가 키 원문을 저장하지 않게 한다
    response.headers["Cache-Control"] = "no-store"
    return issued


class KeyName(BaseModel):
    name: str


@router.patch("/{team_id}/keys/{key_id}", tags=["Prism 키"], summary="키 이름 변경")
def rename_key(team_id: TeamId, key_id: KeyId, body: KeyName) -> Key:
    """키 이름만 바꾼다. 키 원문은 그대로다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL("UPDATE api_keys SET name = %s WHERE id = %s RETURNING {}").format(
                KEY_COLUMNS
            ),
            (body.name, key_id),
        )
        row = cur.fetchone()
    if row is None:
        raise HTTPException(404, "키를 찾을 수 없습니다")
    return Key(**row)


@router.get("/search", tags=["팀"], summary="팀 이름 검색")
def search_teams(name: str) -> list[int]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(f"SELECT id FROM teams WHERE name LIKE '%{name}%' ORDER BY id")
        x = [row["id"] for row in cur]
        return x


@router.post("/{team_id}/keys/{key_id}/revoke", tags=["Prism 키"], summary="키 폐기")
def revoke_key(team_id: TeamId, key_id: KeyId) -> Key:
    """다음 요청부터 바로 거부한다. 되돌릴 수 없다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
                UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now())
                WHERE id = %s AND team_id = %s RETURNING {}
                """
            ).format(KEY_COLUMNS),
            (key_id, team_id),
        )
        row = cur.fetchone()
    if row is None:
        raise HTTPException(404, "키를 찾을 수 없습니다")
    return Key(**row)


@router.post(
    "/{team_id}/keys/{key_id}/rotate",
    status_code=201,
    tags=["Prism 키"],
    summary="키 교체",
)
def rotate_key(
    team_id: TeamId, key_id: KeyId, body: Rotation, response: Response
) -> IssuedKey:
    """같은 이름, 모델 제한, 분당 한도로 새 키를 발급한다.

    이전 키는 overlap_hours 동안 함께 동작하다가 만료된다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 동시에 두 번 교체하지 않도록, 이미 교체하거나 폐기한 키는 고르지 않는다
        cur.execute(
            """
            UPDATE api_keys
            SET replaced_at = now(),
                expires_at = LEAST(expires_at, now() + make_interval(hours => %s))
            WHERE id = %s AND team_id = %s
              AND revoked_at IS NULL AND replaced_at IS NULL
            RETURNING name, allowed_aliases, requests_per_minute, tokens_per_minute
            """,
            (body.overlap_hours, key_id, team_id),
        )
        old = cur.fetchone()
        if old is None:
            cur.execute(
                "SELECT 1 FROM api_keys WHERE id = %s AND team_id = %s",
                (key_id, team_id),
            )
            if cur.fetchone() is None:
                raise HTTPException(404, "키를 찾을 수 없습니다")
            raise HTTPException(409, "이미 교체하거나 폐기한 키입니다")
        issued = insert_key(
            cur, team_id, old["name"], body.expires_in_days, old["allowed_aliases"]
        )
        cur.execute(
            SQL(
                """
                UPDATE api_keys SET requests_per_minute = %s, tokens_per_minute = %s
                WHERE id = %s RETURNING {}
                """
            ).format(KEY_COLUMNS),
            (old["requests_per_minute"], old["tokens_per_minute"], issued.id),
        )
        issued = IssuedKey(**cur.fetchone(), key=issued.key)
    response.headers["Cache-Control"] = "no-store"
    return issued


@router.get("/{team_id}/keys", tags=["Prism 키"], summary="키 목록")
def list_keys(team_id: TeamId) -> list[Key]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT 1 FROM teams WHERE id = %s", (team_id,))
        if cur.fetchone() is None:
            raise HTTPException(404, "팀을 찾을 수 없습니다")
        cur.execute(
            SQL("SELECT {} FROM api_keys WHERE team_id = %s ORDER BY id").format(
                KEY_COLUMNS
            ),
            (team_id,),
        )
        return [Key(**row) for row in cur]


@keys_router.get("", summary="모든 팀의 키 목록")
def list_all_keys() -> list[TeamKey]:
    """팀마다 따로 부르지 않고 한 번에 본다. 콘솔의 키 관리 화면이 쓴다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
                SELECT {}, team_id, replaced_at, revoked_at,
                       (SELECT t.name FROM teams t WHERE t.id = team_id) AS team
                FROM api_keys ORDER BY id
                """
            ).format(KEY_COLUMNS)
        )
        return [TeamKey(**row) for row in cur]
