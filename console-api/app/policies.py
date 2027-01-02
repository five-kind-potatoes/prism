"""정책. 가드레일과 사용 모델을 묶어 전 직원이나 팀에 적용한다.

예산은 여기에 저장하지 않는다. 예산 화면과 정책 화면이 teams의 같은 값을 고친다.
"""

from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from psycopg import Connection, errors
from psycopg.rows import dict_row
from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.auth import require_admin
from app.db import connect
from app.guardrails import Reason, RowId, text

router = APIRouter(
    prefix="/policies", dependencies=[Depends(require_admin)], tags=["정책"]
)

# follow는 다음 순서의 정책을 따른다는 뜻이다. 순서는 DB의 policy_line에 있다
Mode = Literal["follow", "all", "chosen"]
ALL = "전 직원"
MOVED = "다른 관리자가 먼저 저장함. 새로고침 후 다시 시도 필요"


class NewPolicy(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: text(20, 1)
    team_id: Annotated[int, Field(ge=1, lt=2**63)] | None = None  # 비우면 전 직원
    is_first: bool = False  # 팀 정책보다 먼저 적용한다. 전 직원 정책만 켤 수 있다
    guard_mode: Mode = "follow"
    guardrail_ids: Annotated[list[int], Field(max_length=200)] = []
    alias_mode: Mode = "follow"
    aliases: Annotated[list[text(100, 1)], Field(max_length=200)] = []

    @model_validator(mode="after")
    def check(self):
        for mode, chosen in (
            (self.guard_mode, self.guardrail_ids),
            (self.alias_mode, self.aliases),
        ):
            if (mode == "chosen") != bool(chosen):
                raise ValueError("직접 선택일 때만 한 개 이상 고릅니다")
            if len(chosen) != len(set(chosen)):
                raise ValueError("같은 것을 두 번 골랐습니다")
        if self.is_first and self.team_id is not None:
            raise ValueError("우선 적용은 전 직원 정책만 가능합니다")
        return self


class PolicyChange(NewPolicy):
    version: int  # 읽었을 때의 값. 그사이 다른 사람이 저장했으면 거절한다
    reason: text(100, 1)


class Switch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    is_on: bool
    version: int
    reason: text(100, 1)


class Rail(BaseModel):
    id: int
    name: str


class Policy(BaseModel):
    id: int
    name: str
    team_id: int | None
    team: str | None
    is_base: bool
    is_on: bool
    is_first: bool
    guard_mode: Mode
    guardrails: list[Rail]
    alias_mode: Mode
    aliases: list[str]
    version: int
    updated_at: datetime


class Applied(BaseModel):
    """팀 하나에 지금 적용되는 정책"""

    team_id: int
    team: str
    policy_ids: list[int]  # 먼저 확인하는 순서
    guard_policy_id: int  # 가드레일을 정한 정책
    alias_policy_id: int  # 사용 모델을 정한 정책


class ChangeRecord(BaseModel):
    id: int
    policy_id: int
    policy: str
    summary: str
    reason: str | None
    employee_no: str | None  # 비어 있으면 관리자 토큰을 쓴 프로그램이다
    name: str
    team: str | None  # 바꾼 사람이 지금 속한 부서
    created_at: datetime


def read(conn: Connection, policy_id: int | None = None) -> list[Policy]:
    """전 직원 정책이 맨 위, 기본 정책이 맨 아래다."""
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT p.*, t.name AS team,
                COALESCE((
                    SELECT jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name)
                                     ORDER BY g.id)
                    FROM policy_guardrails m JOIN guardrails g ON g.id = m.guardrail_id
                    WHERE m.policy_id = p.id
                ), '[]') AS guardrails,
                ARRAY(SELECT alias FROM policy_aliases
                      WHERE policy_id = p.id ORDER BY alias) AS aliases
            FROM policies p LEFT JOIN teams t ON t.id = p.team_id
            WHERE %(id)s::bigint IS NULL OR p.id = %(id)s
            ORDER BY p.is_base, p.team_id IS NOT NULL, p.is_first DESC, t.name, p.id
            """,
            {"id": policy_id},
        )
        return [Policy(**row) for row in cur]


def lock(conn: Connection) -> None:
    """켜진 정책은 대상마다 하나라서, 바꾸는 동안 다른 관리자는 기다린다."""
    conn.execute("LOCK TABLE policies IN SHARE ROW EXCLUSIVE MODE")


def find(conn: Connection, policy_id: int, version: int) -> Policy:
    found = read(conn, policy_id)
    if not found:
        raise HTTPException(404, "정책 없음")
    if found[0].version != version:
        raise HTTPException(409, MOVED)
    return found[0]


def record(
    conn: Connection,
    request: Request,
    policy_id: int,
    policy: str,
    summary: str,
    reason: str | None = None,
) -> None:
    actor = request.state.actor
    conn.execute(
        """
        INSERT INTO policy_changes
            (policy_id, policy, summary, reason, employee_no, name)
        VALUES (%s, %s, %s, %s, %s, %s)
        """,
        (policy_id, policy, summary, reason, actor.employee_no, actor.name),
    )


def write_choices(conn: Connection, policy_id: int, body: NewPolicy) -> None:
    for table, column, chosen in (
        ("policy_guardrails", "guardrail_id", body.guardrail_ids),
        ("policy_aliases", "alias", body.aliases),
    ):
        conn.execute(f"DELETE FROM {table} WHERE policy_id = %s", (policy_id,))
        for value in chosen:
            conn.execute(
                f"INSERT INTO {table} (policy_id, {column}) VALUES (%s, %s)",
                (policy_id, value),
            )


def turn_off_others(
    conn: Connection,
    request: Request,
    policy_id: int,
    name: str,
    team_id: int | None,
    reason: str,
) -> None:
    """같은 대상에 켜져 있던 정책을 끈다."""
    for other_id, other in conn.execute(
        """
        UPDATE policies SET is_on = false, version = version + 1, updated_at = now()
        WHERE is_on AND NOT is_base AND id <> %s AND team_id IS NOT DISTINCT FROM %s
        RETURNING id, name
        """,
        (policy_id, team_id),
    ).fetchall():
        record(conn, request, other_id, other, f"끄기({name} 켜짐)", reason)


def explain(error: errors.IntegrityError) -> HTTPException:
    """저장하지 못한 까닭"""
    if isinstance(error, errors.UniqueViolation):
        return HTTPException(409, "같은 이름 있음")
    return HTTPException(
        409, "지워진 팀, 가드레일, 모델이 있음. 새로고침 후 다시 선택 필요"
    )


def summarize(before: Policy, after: Policy) -> str:
    """무엇이 바뀌었는지. 바뀐 것이 없으면 빈 글이다."""
    changes = [f"이름({after.name})"] if after.name != before.name else []
    if after.team_id != before.team_id:
        changes.append(f"적용 대상({after.team or ALL})")
    if after.is_first != before.is_first:
        changes.append("우선 적용 " + ("켜기" if after.is_first else "끄기"))
    for label, mode, chosen in (
        ("가드레일", "guard_mode", "guardrails"),
        ("사용 모델", "alias_mode", "aliases"),
    ):
        if (getattr(before, mode), getattr(before, chosen)) != (
            getattr(after, mode),
            getattr(after, chosen),
        ):
            changes.append(f"{label}({choice_of(after, mode, chosen)})")
    return ", ".join(changes)


def choice_of(policy: Policy, mode: str, chosen: str) -> str:
    picked = [getattr(one, "name", one) for one in getattr(policy, chosen)]
    words = {"follow": "상위 정책 따름", "all": "전체"}
    return words.get(getattr(policy, mode)) or ", ".join(picked)


@router.get("", summary="정책 목록")
def list_policies() -> list[Policy]:
    with connect() as conn:
        return read(conn)


@router.get("/applied", summary="팀별 적용 정책")
def list_applied() -> list[Applied]:
    """게이트웨이와 같은 순서(policy_line)로 팀마다 어느 정책을 따르는지 찾는다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT t.id AS team_id, t.name AS team, line.*
            FROM teams t, LATERAL (
                SELECT array_agg(p.id ORDER BY place) AS policy_ids,
                       (array_agg(p.id ORDER BY place)
                            FILTER (WHERE p.guard_mode <> 'follow'))[1]
                            AS guard_policy_id,
                       (array_agg(p.id ORDER BY place)
                            FILTER (WHERE p.alias_mode <> 'follow'))[1]
                            AS alias_policy_id
                FROM policy_line(t.id) l JOIN policies p ON p.id = l.id
            ) line
            WHERE t.closed_at IS NULL ORDER BY t.name
            """
        )
        return [Applied(**row) for row in cur]


@router.get("/guardrails", summary="정책에 담을 수 있는 가드레일의 이름")
def list_guardrails() -> list[Rail]:
    """정책을 보기만 하는 사람은 가드레일 화면을 볼 수 없어서 이름만 따로 준다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT id, name FROM guardrails ORDER BY id")
        return [Rail(**row) for row in cur]


@router.get("/changes", summary="정책 변경 기록")
def list_changes(
    limit: Annotated[int, Query(ge=1, le=1000)] = 100,
    before: Annotated[int, Query(ge=1, lt=2**63)] = 2**63 - 1,
) -> list[ChangeRecord]:
    """최근 것부터 본다. 더 오래된 것은 받은 마지막 id를 before에 넣어 이어서 받는다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT c.*, t.name AS team
            FROM policy_changes c
            LEFT JOIN login_accounts a ON a.employee_no = c.employee_no
            LEFT JOIN teams t ON t.id = a.team_id
            WHERE c.id < %s ORDER BY c.id DESC LIMIT %s
            """,
            (before, limit),
        )
        return [ChangeRecord(**row) for row in cur]


@router.post("", status_code=201, summary="정책 만들기")
def create_policy(body: NewPolicy, request: Request) -> Policy:
    """꺼진 채로 만든다. 켜야 적용된다."""
    try:
        with connect() as conn:
            lock(conn)
            policy_id = conn.execute(
                """
                INSERT INTO policies (name, team_id, is_first, guard_mode, alias_mode)
                VALUES (%(name)s, %(team_id)s, %(is_first)s, %(guard_mode)s,
                        %(alias_mode)s) RETURNING id
                """,
                body.model_dump(),
            ).fetchone()[0]
            write_choices(conn, policy_id, body)
            record(conn, request, policy_id, body.name, "새로 만듦")
            return read(conn, policy_id)[0]
    except errors.IntegrityError as error:
        raise explain(error) from error


@router.put("/{policy_id}", summary="정책 저장")
def save_policy(policy_id: RowId, body: PolicyChange, request: Request) -> Policy:
    """켜진 정책이면 다음 질문부터 바로 적용된다."""
    try:
        with connect() as conn:
            lock(conn)
            before = find(conn, policy_id, body.version)
            if before.is_base and (
                body.team_id is not None
                or body.is_first
                or "follow" in (body.guard_mode, body.alias_mode)
            ):
                raise HTTPException(400, "기본 정책은 모든 설정을 정해야 함")
            if before.is_on and body.team_id != before.team_id:
                turn_off_others(
                    conn, request, policy_id, body.name, body.team_id, body.reason
                )
            conn.execute(
                """
                UPDATE policies
                SET name = %(name)s, team_id = %(team_id)s, is_first = %(is_first)s,
                    guard_mode = %(guard_mode)s, alias_mode = %(alias_mode)s,
                    version = version + 1, updated_at = now()
                WHERE id = %(id)s
                """,
                body.model_dump() | {"id": policy_id},
            )
            write_choices(conn, policy_id, body)
            after = read(conn, policy_id)[0]
            summary = summarize(before, after)
            if not summary:
                raise HTTPException(400, "바뀐 내용 없음")
            record(conn, request, policy_id, after.name, summary, body.reason)
            return after
    except errors.IntegrityError as error:
        raise explain(error) from error


@router.put("/{policy_id}/switch", summary="정책 켜고 끄기")
def switch_policy(policy_id: RowId, body: Switch, request: Request) -> Policy:
    """켜면 같은 대상에 켜져 있던 정책은 꺼진다. 다음 질문부터 바로 적용된다."""
    with connect() as conn:
        lock(conn)
        policy = find(conn, policy_id, body.version)
        if policy.is_base:
            raise HTTPException(400, "기본 정책은 끌 수 없음")
        if policy.is_on == body.is_on:
            raise HTTPException(400, "바뀐 내용 없음")
        if body.is_on:
            turn_off_others(
                conn, request, policy_id, policy.name, policy.team_id, body.reason
            )
        conn.execute(
            """
            UPDATE policies SET is_on = %s, version = version + 1, updated_at = now()
            WHERE id = %s
            """,
            (body.is_on, policy_id),
        )
        summary = "켜기" if body.is_on else "끄기"
        record(conn, request, policy_id, policy.name, summary, body.reason)
        return read(conn, policy_id)[0]


@router.delete("/{policy_id}", status_code=204, summary="정책 지우기")
def delete_policy(policy_id: RowId, reason: Reason, request: Request) -> None:
    """꺼진 정책만 지운다. 변경 기록은 남는다."""
    with connect() as conn:
        lock(conn)
        found = read(conn, policy_id)
        if not found:
            raise HTTPException(404, "정책 없음")
        if found[0].is_base:
            raise HTTPException(400, "기본 정책은 삭제할 수 없음")
        if found[0].is_on:
            raise HTTPException(409, "사용 중인 정책은 끈 뒤 삭제 가능")
        conn.execute("DELETE FROM policies WHERE id = %s", (policy_id,))
        record(conn, request, policy_id, found[0].name, "삭제", reason)
