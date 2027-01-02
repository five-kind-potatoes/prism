"""전사 정책. 모든 팀에 적용하는 회사 기준과, 결재와 연동 값을 다루는 방법을 정한다.

검사 항목은 항상 검사하는 것에 팀 정책이 더하기만 한다. 모델과 MCP 도구는 여기서 허용한 것 안에서
팀 정책과 접근 권한이 고른다. 합치는 계산은 게이트웨이가 한다.
"""

from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from psycopg import Connection, errors
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import BaseModel, ConfigDict, Field

from app.auth import require_admin
from app.budget_requests import MyAccount
from app.db import connect
from app.guardrails import text
from app.org_scope import (
    COMPANY,
    NONE,
    TOTAL,
    BudgetScope,
    Scope,
    ScopeChoice,
    read_tree,
)
from app.policies import MOVED, lock, record
from app.security_exceptions import LIVE, TODAY
from app.synced import Edit, lock_teams, read_edits, restore, restore_all
from app.teams import TeamId

router = APIRouter(
    prefix="/company-policy", dependencies=[Depends(require_admin)], tags=["정책"]
)
team_router = APIRouter(dependencies=[Depends(require_admin)], tags=["정책"])
my_router = APIRouter(prefix="/auth/me/approval-rules", tags=["전자결재"])

NAME = "전사 정책"  # 변경 기록에 정책 이름으로 적는다
# always=모든 팀, team=정책에서 고른 팀만, out=회사 기준에서 뺌
ItemMode = Literal["always", "team", "out"]
MODES = {"always": "항상 검사", "team": "팀에서 선택", "out": "빼기"}
Id = Annotated[int, Field(ge=1, lt=2**63)]
Tools = Annotated[list[text(200, 1)], Field(max_length=500)]
# 결재경로를 거칠지 정하는 항목과 변경 기록에 적는 말
SWITCHES = {
    "approves_budget": ("예산 신청", "전자결재", "바로 관리자 승인"),
    "approves_exception": ("보안 예외 신청", "전자결재", "바로 관리자 승인"),
}

KINDS = {"budget": "예산", "org": "조직"}


class Rules(BaseModel):
    """결재와 연동 값을 다루는 방법"""

    approves_budget: bool  # 예산 신청이 결재경로를 거치는지
    approves_exception: bool  # 보안 예외 신청이 결재경로를 거치는지
    can_edit_budget: bool  # 아니면 연동 값으로 고정
    budget_move: BudgetScope  # 고칠 수 있을 때 어디까지인지
    can_edit_org: bool
    org_move: Scope


class Item(BaseModel):
    id: int
    name: str
    action: Literal["block", "mask", "log"]  # 여러 가드레일에 있으면 가장 강한 처리
    guardrails: list[str]  # 담긴 가드레일의 이름
    mode: ItemMode
    used_by: list[str]  # 쓰고 있는 정책의 이름과 보안 예외의 수. 빼기 전에 알린다


class Alias(BaseModel):
    alias: str
    is_allowed: bool


class Tool(BaseModel):
    name: str
    description: str


class Server(BaseModel):
    id: int
    name: str
    tools: list[Tool]  # 서버에서 마지막으로 받은 도구
    allowed: list[str] | None  # 비어 있으면 뺀 서버, null이면 제한하지 않음


class Company(Rules):
    items: list[Item]
    aliases: list[Alias]
    servers: list[Server]
    version: int
    updated_at: datetime
    edits: list[Edit]  # 받은 값과 다른 예산과 조직
    budget_synced_at: datetime | None  # 마지막으로 받은 때
    org_synced_at: datetime | None
    scopes: list[ScopeChoice]  # 지금 조직도에서 고를 수 있는 이동 범위


class CompanyChange(Rules):
    model_config = ConfigDict(extra="forbid")

    items: Annotated[dict[Id, ItemMode], Field(max_length=5000)]
    blocked_aliases: Annotated[list[text(100, 1)], Field(max_length=200)]
    servers: Annotated[dict[Id, Tools | None], Field(max_length=500)]
    version: int  # 읽었을 때의 값. 그사이 다른 사람이 저장했으면 거절한다
    reason: text(100, 1)


class Restore(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["budget", "org"]
    reason: text(100, 1)


def read_rules(conn: Connection) -> Rules:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT * FROM company_policy")
        return Rules(**cur.fetchone())


def read(conn: Connection) -> Company:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT *, (SELECT max(budget_synced_at) FROM teams) AS budget_synced_at,
                   (SELECT max(hr_synced_at) FROM teams) AS org_synced_at
            FROM company_policy
            """
        )
        company = cur.fetchone()
        cur.execute(
            SQL(
                """
                SELECT i.id, i.name, COALESCE(c.mode, 'always') AS mode,
                    (ARRAY['block', 'mask', 'log'])[
                        min(array_position(ARRAY['block', 'mask', 'log'], m.action))
                    ] AS action,
                    array_agg(g.name ORDER BY g.id) AS guardrails,
                    ARRAY(
                        SELECT DISTINCT p.name
                        FROM policy_guardrails g
                        JOIN policies p ON p.id = g.policy_id
                        JOIN guardrail_members used USING (guardrail_id)
                        WHERE used.item_id = i.id ORDER BY 1
                    ) || ARRAY(
                        SELECT '보안 예외 ' || count(*) || '건'
                        FROM security_exceptions e
                        JOIN security_exception_items x ON x.exception_id = e.id
                        WHERE x.item_id = i.id AND (
                            (e.status = 'pending' AND e.end_on >= {}) OR {}
                        )
                        HAVING count(*) > 0
                    ) AS used_by
                FROM guardrail_items i
                JOIN guardrail_members m ON m.item_id = i.id
                JOIN guardrails g ON g.id = m.guardrail_id
                LEFT JOIN company_policy_items c ON c.item_id = i.id
                GROUP BY i.id, c.mode ORDER BY min(g.id), min(m.position), i.id
                """
            ).format(TODAY, LIVE)
        )
        items = cur.fetchall()
        cur.execute(
            """
            SELECT alias, alias NOT IN (
                SELECT alias FROM company_policy_aliases) AS is_allowed
            FROM model_aliases ORDER BY alias
            """
        )
        aliases = cur.fetchall()
        cur.execute(
            """
            SELECT s.id, s.display_name AS name, s.cached_tools, c.tools AS allowed
            FROM mcp_servers s LEFT JOIN company_policy_servers c ON c.server_id = s.id
            ORDER BY s.display_name, s.id
            """
        )
        servers = [
            Server(
                id=row["id"],
                name=row["name"],
                allowed=row["allowed"],
                tools=[
                    Tool(name=t["name"], description=t.get("description") or "")
                    for t in row["cached_tools"]
                    if t.get("name")
                ],
            )
            for row in cur
        ]
        scopes = read_tree(cur).choices()
    return Company(
        **company,
        items=items,
        aliases=aliases,
        servers=servers,
        edits=read_edits(conn),
        scopes=scopes,
    )


def summarize(before: Company, after: Company) -> str:
    """무엇이 바뀌었는지. 바뀐 것이 없으면 빈 글이다."""
    changes = []
    modes = {item.id: item.mode for item in before.items}
    changes += [
        f"{item.name}({MODES[item.mode]})"
        for item in after.items
        if item.mode != modes.get(item.id)
    ]
    allowed = {alias.alias: alias.is_allowed for alias in before.aliases}
    changes += [
        f"{alias.alias}({'허용' if alias.is_allowed else '막기'})"
        for alias in after.aliases
        if alias.is_allowed != allowed.get(alias.alias)
    ]
    tools = {server.id: server.allowed for server in before.servers}
    for server in after.servers:
        old, new = tools.get(server.id), server.allowed
        if (None if old is None else set(old)) != (None if new is None else set(new)):
            what = (
                "제한 없음"
                if new is None
                else f"권한 {len(new)}개 허용"
                if new
                else "빼기"
            )
            changes.append(f"{server.name}({what})")
    for field, (name, on, off) in SWITCHES.items():
        if getattr(before, field) != getattr(after, field):
            changes.append(f"{name}({on if getattr(after, field) else off})")
    for kind, name in KINDS.items():
        if (now := reach(after, kind)) != reach(before, kind):
            changes.append(f"{name} 수정({name_reach(now, after.scopes)})")
    return ", ".join(changes)


def name_reach(scope: int, choices: list[ScopeChoice]) -> str:
    """화면과 같은 말. 모든 부서는 그 조직도의 마지막 단계다"""
    if scope == NONE:
        return "연동 값으로 고정"
    if scope == TOTAL:
        return "전체 수정"
    return f"{len(choices) if scope == COMPANY else scope}단계 이동"


def reach(rules: Rules, kind: str) -> int:
    """예산이나 조직을 얼마나 넓게 바꿀 수 있는지"""
    return (
        getattr(rules, f"{kind}_move") if getattr(rules, f"can_edit_{kind}") else NONE
    )


def write(conn: Connection, body: CompanyChange) -> None:
    conn.execute("DELETE FROM company_policy_items")
    conn.execute("DELETE FROM company_policy_aliases")
    conn.execute("DELETE FROM company_policy_servers")
    with conn.cursor() as cur:
        cur.executemany(
            "INSERT INTO company_policy_items VALUES (%s, %s)",
            [(id_, mode) for id_, mode in body.items.items() if mode != "always"],
        )
        cur.executemany(
            "INSERT INTO company_policy_aliases VALUES (%s)",
            [(alias,) for alias in set(body.blocked_aliases)],
        )
        cur.executemany(
            "INSERT INTO company_policy_servers VALUES (%s, %s)",
            [
                (id_, sorted(set(tools)))
                for id_, tools in body.servers.items()
                if tools is not None
            ],
        )
        cur.execute(
            """
            UPDATE company_policy
            SET approves_budget = %(approves_budget)s,
                approves_exception = %(approves_exception)s,
                can_edit_budget = %(can_edit_budget)s, budget_move = %(budget_move)s,
                can_edit_org = %(can_edit_org)s, org_move = %(org_move)s,
                version = version + 1, updated_at = now()
            """,
            body.model_dump(),
        )


@router.get("", summary="전사 정책 보기")
def get_company(request: Request) -> Company:
    with connect() as conn:
        found = read(conn)
    # 보안 관리자처럼 예산을 볼 수 없는 사람에게는 고친 예산을 보내지 않는다
    actor = request.state.actor
    teams = actor.permissions.get("budget.view", set())
    if actor.role != "admin" and teams is not None:
        found.edits = [
            e for e in found.edits if e.kind != "budget" or e.team_id in teams
        ]
    return found


@router.put("", summary="전사 정책 저장")
def save_company(body: CompanyChange, request: Request) -> Company:
    """다음 질문부터 바로 적용된다. 진행 중인 결재는 원래 경로대로 끝낸다."""
    try:
        with connect() as conn:
            # 정책이 고르는 가드레일과 빼는 검사 항목이 어긋나지 않게 정책도 함께 잠근다
            lock(conn)
            conn.execute("SELECT 1 FROM company_policy FOR UPDATE")
            before = read(conn)
            if before.version != body.version:
                raise HTTPException(409, MOVED)
            changed = [
                f for f in Rules.model_fields if getattr(before, f) != getattr(body, f)
            ]
            if changed and request.state.actor.role != "admin":
                raise HTTPException(
                    403, "전자결재, 예산·조직 수정은 전체 관리자만 변경 가능"
                )
            # 보내지 않은 것은 그대로 둔다. 화면을 연 뒤에 등록된 항목이 조용히 바뀌지 않게 한다
            body.items = {i.id: i.mode for i in before.items} | body.items
            body.servers = {s.id: s.allowed for s in before.servers} | body.servers
            if {a.alias for a in before.aliases} <= set(body.blocked_aliases) and (
                before.aliases
            ):
                raise HTTPException(422, "허용할 모델 한 개 이상 필요")
            write(conn, body)
            # 좁힌 범위 밖에서 고친 것이 남지 않게 연동 값으로 돌린다
            for kind in KINDS:
                if reach(body, kind) < reach(before, kind):
                    restore_all(conn, kind)
            after = read(conn)
            summary = summarize(before, after)
            if not summary:
                raise HTTPException(400, "바뀐 내용 없음")
            record(conn, request, 0, NAME, summary, body.reason)
            return after
    except errors.IntegrityError as error:
        raise HTTPException(
            409, "지워진 검사 항목, 모델, 서버가 있음. 새로고침 후 다시 선택 필요"
        ) from error


@team_router.post(
    "/teams/{team_id}/restore", status_code=204, summary="연동 값으로 되돌리기"
)
def restore_team(team_id: TeamId, body: Restore, request: Request) -> None:
    """관리자가 고친 예산이나 위 조직을 재무·인사 시스템에서 받은 값으로 되돌린다."""
    with connect() as conn:
        lock_teams(conn)
        name = restore(conn, team_id, body.kind)
        if body.kind == "budget" and reach(read_rules(conn), "budget") < TOTAL:
            # 한쪽만 되돌리면 합계가 달라져 옮긴 것을 모두 되돌린다
            restore_all(conn, "budget")
            name = "이동한 조직 모두"
        what = "예산" if body.kind == "budget" else "위 조직"
        record(conn, request, 0, NAME, f"{name} {what} 되돌리기", body.reason)


@my_router.get("", summary="신청할 때 결재경로가 필요한지")
def get_approval_rules(_: MyAccount) -> dict[Literal["budget", "exception"], bool]:
    with connect() as conn:
        rules = read_rules(conn)
    return {"budget": rules.approves_budget, "exception": rules.approves_exception}
