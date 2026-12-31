"""직원이 챗봇 화면에서 본인 키를 직접 발급, 교체, 폐기한다.

Claude Code처럼 직원의 노트북이 Prism에 바로 연결하는 도구에 쓰는 키다. 쓸 수 있는 팀은
콘솔에서 키를 관리하는 사람이 정하고, 그 사람은 직원의 키를 모두 보고 폐기할 수 있다.
"""

from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from psycopg import errors
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import BaseModel, ConfigDict, Field

from app.auth import MyAccount, require_admin
from app.db import connect
from app.teams import (
    KEY_COLUMNS,
    TEAM_COLUMNS,
    IssuedKey,
    KeyId,
    Name,
    Rotation,
    Team,
    TeamId,
    insert_key,
    replace_key,
)

# 직원이 쓰는 주소. 로그인한 본인의 것만 다룬다
my_router = APIRouter(prefix="/auth/me/keys", tags=["내 Prism 키"])
router = APIRouter(dependencies=[Depends(require_admin)], tags=["Prism 키"])

MAX_KEYS = 5  # 한 사람이 함께 쓸 수 있는 키의 수. 도구나 노트북마다 하나씩 쓴다
ROTATION_HOURS = 24  # 교체한 뒤 이전 키도 쓰는 시간. 도구에 새 키를 넣을 시간이다
Days = Annotated[int, Field(ge=1, le=365)]


class NewOwnKey(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Name  # 키를 알아볼 이름. 예: 노트북 Claude Code
    expires_in_days: Days = 90


class OwnRotation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expires_in_days: Days = 90


class OwnKey(BaseModel):
    id: int
    name: str
    key_prefix: str
    status: str
    expires_at: datetime | None
    created_at: datetime


class OwnKeys(BaseModel):
    can_issue: bool  # 직접 발급하고 교체할 수 있는 팀인지. 폐기는 언제나 할 수 있다
    keys: list[OwnKey]


class OwnKeySetting(BaseModel):
    model_config = ConfigDict(extra="forbid")

    is_on: bool


def lock_team(cur, account_id: int) -> int:
    """직원의 줄을 잠그고, 직접 발급할 수 있는 팀이면 팀 번호를 돌려준다."""
    cur.execute(
        "SELECT a.team_id, t.allows_own_keys"
        " FROM login_accounts a LEFT JOIN teams t ON t.id = a.team_id"
        " WHERE a.id = %s FOR UPDATE OF a",
        (account_id,),
    )
    row = cur.fetchone()
    if row is None or not row["allows_own_keys"]:
        raise HTTPException(403, "키를 직접 발급할 수 있는 팀이 아닙니다")
    return row["team_id"]


@my_router.get("", summary="내 Prism 키")
def list_mine(account_id: MyAccount) -> OwnKeys:
    """폐기한 키와 만료된 지 30일이 지난 키는 뺀다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
                SELECT {} FROM api_keys
                WHERE account_id = %s AND revoked_at IS NULL
                  AND (expires_at IS NULL OR expires_at > now() - interval '30 days')
                ORDER BY id DESC
                """
            ).format(KEY_COLUMNS),
            (account_id,),
        )
        keys = [OwnKey(**row) for row in cur.fetchall()]
        cur.execute(
            "SELECT 1 FROM login_accounts a JOIN teams t ON t.id = a.team_id"
            " WHERE a.id = %s AND t.allows_own_keys",
            (account_id,),
        )
        return OwnKeys(can_issue=cur.fetchone() is not None, keys=keys)


@my_router.post("", status_code=201, summary="내 Prism 키 발급")
def issue_mine(body: NewOwnKey, account_id: MyAccount) -> IssuedKey:
    """키 원문은 이 응답에서만 볼 수 있다. 비용은 팀 예산에서 나가고 직원 한도에도 들어간다."""
    try:
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            team_id = lock_team(cur, account_id)
            cur.execute(
                "SELECT count(*) AS count FROM api_keys WHERE account_id = %s"
                " AND revoked_at IS NULL AND replaced_at IS NULL"
                " AND (expires_at IS NULL OR expires_at > now())",
                (account_id,),
            )
            if cur.fetchone()["count"] >= MAX_KEYS:
                raise HTTPException(
                    409,
                    f"키는 {MAX_KEYS}개까지 쓸 수 있습니다. 쓰지 않는 키를 폐기해 주세요",
                )
            return insert_key(
                cur, team_id, body.name, body.expires_in_days, None, account_id
            )
    except errors.UniqueViolation as error:
        raise HTTPException(
            409, "같은 이름의 키가 있습니다. 그 키를 교체하거나 다른 이름을 적어 주세요"
        ) from error


@my_router.post("/{key_id}/rotate", status_code=201, summary="내 Prism 키 교체")
def rotate_mine(key_id: KeyId, body: OwnRotation, account_id: MyAccount) -> IssuedKey:
    """이전 키도 하루 동안 함께 동작한다. 팀을 옮겼으면 새 키는 지금 팀의 키가 된다."""
    rotation = Rotation(
        overlap_hours=ROTATION_HOURS, expires_in_days=body.expires_in_days
    )
    try:
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            team_id = lock_team(cur, account_id)
            return replace_key(cur, key_id, rotation, team_id, account_id=account_id)
    except errors.UniqueViolation as error:
        raise HTTPException(409, "지금 팀에 같은 이름의 키가 있습니다") from error


@my_router.delete("/{key_id}", status_code=204, summary="내 Prism 키 폐기")
def revoke_mine(key_id: KeyId, account_id: MyAccount) -> None:
    """다음 요청부터 바로 거부한다. 되돌릴 수 없다."""
    with connect() as conn:
        done = conn.execute(
            "UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now())"
            " WHERE id = %s AND account_id = %s",
            (key_id, account_id),
        )
        if done.rowcount == 0:
            raise HTTPException(404, "키를 찾을 수 없습니다")


@router.put("/teams/{team_id}/own-keys", summary="직원의 직접 발급 켜기, 끄기")
def set_own_keys(team_id: TeamId, body: OwnKeySetting) -> Team:
    """꺼도 이미 발급한 키는 계속 동작한다. 막으려면 키를 폐기한다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                "UPDATE teams SET allows_own_keys = %s WHERE id = %s RETURNING {}"
            ).format(TEAM_COLUMNS),
            (body.is_on, team_id),
        )
        row = cur.fetchone()
    if row is None:
        raise HTTPException(404, "팀을 찾을 수 없습니다")
    return Team(**row)
