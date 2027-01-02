import hashlib
import secrets
from datetime import datetime
from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Request, Response
from psycopg import errors
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StringConstraints

from app.auth import CAN_LOG_IN, AllowedTeams, require_admin
from app.db import connect
from app.org_scope import describe_limit, read_scope, read_tree
from app.synced import EditReason, check_edit, note_edit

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

# 직원용 키는 팀마다 이 서비스 하나로 모은다. 그래야 통계와 한도가 직원 수만큼 늘지 않는다
EMPLOYEE_SERVICE = "직원용 키"


class NewTeam(BaseModel):
    name: Name


class Team(BaseModel):
    id: int
    name: str
    parent_id: int | None  # 위 조직. 비어 있으면 맨 위 조직이다
    monthly_budget_usd: Decimal  # 이 팀이 직접 내는 비용의 예산
    # 아래 조직까지 합친 예산. 비어 있으면 확인하지 않는다
    org_budget_usd: Decimal | None
    # 한도를 따로 정하지 않은 팀원의 한 달 한도. 비어 있으면 한도가 없다
    default_user_limit_usd: Decimal | None
    on_limit: str  # 예산을 넘을 때: block, downgrade, notify
    low_cost_alias: str | None
    requests_per_minute: int
    tokens_per_minute: int
    budget_synced_at: datetime | None  # 재무 시스템에서 정한 예산을 파일로 받은 시각
    # 조직도 파일로 받은 시각. 있으면 이름을 바꾸거나 지울 수 없다
    hr_synced_at: datetime | None
    # 전사 정책에서 금액과 위 조직을 고정했는지
    is_budget_locked: bool
    is_budget_movable: bool  # 고정했지만 조직끼리 옮길 수는 있는지
    is_parent_locked: bool
    allows_tool_login: bool  # 직원이 개발 도구를 로그인으로 쓸 수 있는지
    code: str | None  # 인사 시스템의 조직 코드
    closed_at: datetime | None  # 조직도 파일에서 빠져 없어진 조직으로 처리한 시각
    created_at: datetime


class Parent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    parent_id: Annotated[int, Field(ge=1, le=2**63 - 1)] | None  # null이면 맨 위로
    reason: EditReason = None


class NewKey(BaseModel):
    name: Name  # 키를 쓸 서비스 이름. 직원용 키면 키를 알아볼 이름
    # 직원 한 명이 쓰는 키(Claude Code 등)면 그 직원. 비용과 한도를 이 직원으로 센다
    account_id: Annotated[int, Field(ge=1, le=2**63 - 1)] | None = None
    expires_in_days: ExpiresInDays = 90
    # 쓸 수 있는 별칭. 적지 않으면 모든 별칭을 쓸 수 있다
    allowed_aliases: Annotated[list[str], Field(min_length=1)] | None = None


class Rotation(BaseModel):
    overlap_hours: Annotated[int, Field(ge=0, le=168)] = 24  # 이전 키도 쓰는 시간
    expires_in_days: ExpiresInDays = 90  # 새 키의 만료일


class KeySwitch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    is_enabled: StrictBool


class Key(BaseModel):
    id: int
    name: str
    employee: str | None  # 직원용 키의 주인. 서비스의 키면 비어 있다
    key_prefix: str
    status: str  # 사용 중, 교체됨(만료 전까지 동작), 꺼짐, 만료됨, 폐기됨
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
    disabled_at: datetime | None  # 끈 시각. 켜져 있으면 비어 있다


class IssuedKey(Key):
    key: str  # 키 원문. 발급할 때 한 번만 보낸다


TEAM_COLUMNS = SQL(
    """
    id, name, parent_id, monthly_budget_usd, org_budget_usd, default_user_limit_usd, on_limit, low_cost_alias,
    requests_per_minute, tokens_per_minute, budget_synced_at, hr_synced_at,
    allows_tool_login, code, closed_at, created_at,
    NOT (SELECT can_edit_budget FROM company_policy) AS is_budget_locked,
    (SELECT NOT can_edit_budget AND budget_move <> 0 FROM company_policy)
        AS is_budget_movable,
    (SELECT NOT can_edit_org AND org_move = 0 FROM company_policy)
        AS is_parent_locked
    """
)

KEY_COLUMNS = SQL(
    """
    id, name, key_prefix, allowed_aliases, requests_per_minute, tokens_per_minute,
    expires_at, created_at,
    (SELECT a.name FROM login_accounts a WHERE a.id = account_id) AS employee,
    CASE WHEN revoked_at IS NOT NULL THEN '폐기됨'
         WHEN expires_at <= now() THEN '만료됨'
         WHEN disabled_at IS NOT NULL THEN '꺼짐'
         WHEN replaced_at IS NOT NULL THEN '교체됨'
         ELSE '사용 중' END AS status
    """
)


def insert_key(
    cur,
    team_id: int,
    name: str,
    days: int,
    aliases: list[str] | None,
    account_id: int | None,
):
    """새 키를 만들어 해시만 저장하고, 원문은 돌려주기만 한다.

    이 팀에 같은 이름의 서비스가 있으면 그 서비스에 연결하고, 없으면 등록한다.
    """
    key = "prism-" + secrets.token_urlsafe(32)
    # DO NOTHING은 이미 있는 줄을 돌려주지 않으므로, 값을 바꾸지 않는 UPDATE로 id를 받는다
    cur.execute(
        """
        INSERT INTO services (team_id, name) VALUES (%s, %s)
        ON CONFLICT (team_id, name) DO UPDATE SET name = EXCLUDED.name
        RETURNING id
        """,
        (team_id, EMPLOYEE_SERVICE if account_id else name),
    )
    service_id = cur.fetchone()["id"]
    cur.execute(
        SQL(
            """
            INSERT INTO api_keys
                (team_id, service_id, name, key_prefix, key_hash, expires_at,
                 allowed_aliases, account_id)
            VALUES (%s, %s, %s, %s, %s, now() + make_interval(days => %s), %s, %s)
            RETURNING {}
            """
        ).format(KEY_COLUMNS),
        (
            team_id,
            service_id,
            name,
            key[:12],
            hashlib.sha256(key.encode()).digest(),
            days,
            aliases,
            account_id,
        ),
    )
    return IssuedKey(**cur.fetchone(), key=key)


def refuse_hr(cur, team_id: int, is_closed_ok: bool = False) -> None:
    """인사 시스템에서 받은 조직은 전체 관리자도 바꿀 수 없다. 올리는 도중이면 기다린다."""
    cur.execute(
        "SELECT hr_synced_at, closed_at FROM teams WHERE id = %s FOR UPDATE", (team_id,)
    )
    row = cur.fetchone()
    if row is None:
        raise HTTPException(404, "팀을 찾을 수 없습니다")
    if row["hr_synced_at"] and not (is_closed_ok and row["closed_at"]):
        raise HTTPException(
            409,
            "인사 시스템에서 받은 조직은 바꿀 수 없습니다. 조직도를 다시 올려 주세요",
        )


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
def list_teams(teams: AllowedTeams) -> list[Team]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
                SELECT {} FROM teams
                WHERE %(teams)s::bigint[] IS NULL OR id = ANY(%(teams)s)
                ORDER BY id
                """
            ).format(TEAM_COLUMNS),
            {"teams": teams},
        )
        return [Team(**row) for row in cur]


@router.patch("/{team_id}", tags=["팀"], summary="팀 이름 바꾸기")
def rename_team(team_id: TeamId, body: NewTeam) -> Team:
    """키, 예산, 사용 기록은 팀 번호로 이어져 있어 그대로다. 전체 관리자만 할 수 있다."""
    try:
        with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
            refuse_hr(cur, team_id)
            cur.execute(
                SQL("UPDATE teams SET name = %s WHERE id = %s RETURNING {}").format(
                    TEAM_COLUMNS
                ),
                (body.name, team_id),
            )
            return Team(**cur.fetchone())
    except errors.UniqueViolation as error:
        raise HTTPException(409, "같은 이름의 팀이 이미 있습니다") from error


@router.delete("/{team_id}", status_code=204, tags=["팀"], summary="팀 지우기")
def delete_team(team_id: TeamId) -> None:
    """아무것도 이어지지 않은 팀만 지운다. 전체 관리자만 할 수 있다.

    키와 사용 기록이 있는 팀을 지우면 지난 비용을 누가 냈는지 알 수 없게 된다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        refuse_hr(cur, team_id, is_closed_ok=True)
        cur.execute(
            """
            SELECT EXISTS (SELECT 1 FROM teams WHERE parent_id = %(id)s) AS "아래 조직",
                   EXISTS (SELECT 1 FROM login_accounts WHERE team_id = %(id)s) AS "직원",
                   EXISTS (SELECT 1 FROM services WHERE team_id = %(id)s)
                       OR EXISTS (SELECT 1 FROM api_keys WHERE team_id = %(id)s)
                       AS "Prism 키",
                   EXISTS (SELECT 1 FROM request_logs WHERE team_id = %(id)s)
                       OR EXISTS (SELECT 1 FROM budget_months WHERE team_id = %(id)s)
                       OR EXISTS (SELECT 1 FROM budget_alerts WHERE team_id = %(id)s)
                       AS "사용 기록",
                   EXISTS (SELECT 1 FROM budget_requests WHERE team_id = %(id)s)
                       AS "예산 신청",
                   EXISTS (SELECT 1 FROM policies WHERE team_id = %(id)s) AS "정책"
            """,
            {"id": team_id},
        )
        if left := [name for name, is_there in cur.fetchone().items() if is_there]:
            raise HTTPException(
                409, f"지울 수 없습니다. 남아 있는 것: {', '.join(left)}"
            )
        cur.execute("DELETE FROM teams WHERE id = %s", (team_id,))


def find_parents(cur, team_id: int) -> set[int | None]:
    """전사 정책의 범위 안에서 위 조직으로 고를 수 있는 조직. None은 맨 위다"""
    cur.execute("SELECT can_edit_org FROM company_policy")
    is_free = cur.fetchone()["can_edit_org"]
    scope, tree = read_scope(cur, "org"), read_tree(cur)
    if team_id not in tree.rows:
        raise HTTPException(404, "팀을 찾을 수 없습니다")
    others = set(tree.rows) - set(tree.inside(team_id))
    if is_free:
        return {None, *others}
    cur.execute(
        "SELECT CASE WHEN hr_synced_at IS NULL THEN parent_id ELSE synced_parent_id END"
        " AS base FROM teams WHERE id = %s",
        (team_id,),
    )
    base = cur.fetchone()["base"]
    return {x for x in others if tree.allows_parent(base, x, scope)}


def refuse_parent(cur, team_id: int, parent_id: int | None) -> str:
    if parent_id in find_parents(cur, team_id):
        return ""
    return f"전사 정책에서 조직 이동은 {describe_limit(read_scope(cur, 'org'))}"


@router.get("/{team_id}/parents", tags=["팀"], summary="위 조직으로 고를 수 있는 조직")
def list_parents(team_id: TeamId) -> list[int | None]:
    """전사 정책의 이동 범위와 조직도를 함께 본다. 맨 위로 옮길 수 있으면 null이 들어 있다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        return sorted(find_parents(cur, team_id), key=lambda id_: id_ or 0)


@router.put("/{team_id}/parent", tags=["팀"], summary="위 조직 정하기")
def set_parent(team_id: TeamId, body: Parent, request: Request) -> Team:
    """다음 요청부터 바로 적용된다. 이번 달에 쓴 금액도 새 위 조직의 합계로 옮겨진다.

    회사나 본부의 예산에서 빠져나갈 수 있어 전체 관리자만 할 수 있다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 두 사람이 동시에 서로의 아래로 옮겨 물고 도는 일이 없게 한 명씩 바꾼다
        cur.execute("LOCK TABLE teams IN SHARE ROW EXCLUSIVE MODE")
        is_synced = check_edit(cur, team_id, "org", body.reason)
        cur.execute(
            "SELECT count(*) AS found, %(parent)s IN (SELECT id FROM org_members(%(id)s))"
            " AS is_below FROM teams WHERE id IN (%(id)s, %(parent)s)",
            {"id": team_id, "parent": body.parent_id},
        )
        row = cur.fetchone()
        if row["is_below"]:
            raise HTTPException(
                422, "자신이나 아래 조직은 위 조직으로 고를 수 없습니다"
            )
        if row["found"] < (1 if body.parent_id is None else 2):
            raise HTTPException(404, "팀을 찾을 수 없습니다")
        if refused := refuse_parent(cur, team_id, body.parent_id):
            raise HTTPException(409, refused)
        cur.execute(
            SQL("UPDATE teams SET parent_id = %s WHERE id = %s RETURNING {}").format(
                TEAM_COLUMNS
            ),
            (body.parent_id, team_id),
        )
        row = cur.fetchone()
        if is_synced:
            note_edit(cur, team_id, "org", request.state.actor, body.reason)
        return Team(**row)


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
            if body.account_id:
                cur.execute(
                    SQL(
                        "SELECT 1 FROM login_accounts"
                        " WHERE id = %s AND team_id = %s AND {}"
                    ).format(CAN_LOG_IN),
                    (body.account_id, team_id),
                )
                if cur.fetchone() is None:
                    raise HTTPException(422, "이 팀에서 직원을 찾을 수 없습니다")
            issued = insert_key(
                cur,
                team_id,
                body.name,
                body.expires_in_days,
                aliases,
                body.account_id,
            )
    except errors.ForeignKeyViolation as error:
        raise HTTPException(404, "팀을 찾을 수 없습니다") from error
    except errors.UniqueViolation as error:
        raise HTTPException(409, "이 팀에 같은 이름의 키가 이미 있습니다") from error
    # 브라우저나 중간 서버가 키 원문을 저장하지 않게 한다
    response.headers["Cache-Control"] = "no-store"
    return issued


@router.post("/{team_id}/keys/{key_id}/revoke", tags=["Prism 키"], summary="키 폐기")
def revoke_key(team_id: TeamId, key_id: KeyId) -> Key:
    """다음 요청부터 바로 거부한다. 되돌릴 수 없다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
                UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now())
                WHERE id = %s AND team_id = %s AND tool IS NULL RETURNING {}
                """
            ).format(KEY_COLUMNS),
            (key_id, team_id),
        )
        row = cur.fetchone()
    if row is None:
        raise HTTPException(404, "키를 찾을 수 없습니다")
    return Key(**row)


@router.patch(
    "/{team_id}/keys/{key_id}/enabled", tags=["Prism 키"], summary="키 켜고 끄기"
)
def switch_key(team_id: TeamId, key_id: KeyId, body: KeySwitch) -> Key:
    """끄면 다음 요청부터 바로 거부하고, 켜면 같은 키를 그대로 다시 쓴다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
                UPDATE api_keys SET disabled_at =
                    CASE WHEN %s THEN NULL ELSE COALESCE(disabled_at, now()) END
                WHERE id = %s AND team_id = %s AND tool IS NULL AND revoked_at IS NULL
                  AND (expires_at IS NULL OR expires_at > now())
                RETURNING {}
                """
            ).format(KEY_COLUMNS),
            (body.is_enabled, key_id, team_id),
        )
        row = cur.fetchone()
        if row is None:
            cur.execute(
                "SELECT 1 FROM api_keys"
                " WHERE id = %s AND team_id = %s AND tool IS NULL",
                (key_id, team_id),
            )
            if cur.fetchone() is None:
                raise HTTPException(404, "키를 찾을 수 없습니다")
            raise HTTPException(409, "만료되거나 폐기한 키는 켜고 끌 수 없습니다")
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

    이전 키는 overlap_hours 동안 함께 동작하다가 만료된다. 꺼 둔 키는 바로 만료된다.
    """
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 동시에 두 번 교체하지 않도록, 이미 교체하거나 폐기한 키는 고르지 않는다
        cur.execute(
            """
            UPDATE api_keys
            SET replaced_at = now(),
                expires_at = LEAST(expires_at, CASE WHEN disabled_at IS NULL
                    THEN now() + make_interval(hours => %s) ELSE now() END)
            WHERE id = %s AND team_id = %s AND tool IS NULL
              AND revoked_at IS NULL AND replaced_at IS NULL
            RETURNING name, allowed_aliases, requests_per_minute, tokens_per_minute,
                account_id
            """,
            (body.overlap_hours, key_id, team_id),
        )
        old = cur.fetchone()
        if old is None:
            cur.execute(
                "SELECT 1 FROM api_keys"
                " WHERE id = %s AND team_id = %s AND tool IS NULL",
                (key_id, team_id),
            )
            if cur.fetchone() is None:
                raise HTTPException(404, "키를 찾을 수 없습니다")
            raise HTTPException(409, "이미 교체하거나 폐기한 키입니다")
        issued = insert_key(
            cur,
            team_id,
            old["name"],
            body.expires_in_days,
            old["allowed_aliases"],
            old["account_id"],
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
            SQL(
                "SELECT {} FROM api_keys"
                " WHERE team_id = %s AND tool IS NULL ORDER BY id"
            ).format(KEY_COLUMNS),
            (team_id,),
        )
        return [Key(**row) for row in cur]


@keys_router.get("", summary="모든 팀의 키 목록")
def list_all_keys(teams: AllowedTeams) -> list[TeamKey]:
    """팀마다 따로 부르지 않고 한 번에 본다. 콘솔의 키 관리 화면이 쓴다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL(
                """
                SELECT {}, team_id, replaced_at, revoked_at, disabled_at,
                       (SELECT t.name FROM teams t WHERE t.id = team_id) AS team
                FROM api_keys
                -- 로그인으로 쓰는 개발 도구는 사람이 발급한 키가 아니다
                WHERE tool IS NULL
                  AND (%(teams)s::bigint[] IS NULL OR team_id = ANY(%(teams)s))
                ORDER BY id
                """
            ).format(KEY_COLUMNS),
            {"teams": teams},
        )
        return [TeamKey(**row) for row in cur]
