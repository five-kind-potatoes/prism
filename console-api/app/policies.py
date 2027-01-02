"""정책. LLM 정책은 가드레일과 사용 모델을, MCP 정책은 도구와 입력·결과 검사를 정한다.

예산은 여기에 저장하지 않는다. 예산 화면과 정책 화면이 teams의 같은 값을 고친다.
"""

from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from psycopg import Connection, errors
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.auth import Actor, require_admin
from app.db import connect
from app.guardrails import Reason, RowId, text
from app.limits import Budget, set_clause
from app.synced import check_edit, note_edit

router = APIRouter(
    prefix="/policies", dependencies=[Depends(require_admin)], tags=["정책"]
)

# follow는 다음 순서의 정책을 따른다는 뜻이다. 순서는 DB의 policy_line에 있다
Mode = Literal["follow", "all", "chosen"]
Kind = Literal["llm", "mcp"]
ALL = "전 직원"
MOVED = "다른 관리자가 먼저 저장함. 새로고침 후 다시 시도 필요"


class NewPolicy(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Kind = "llm"  # 만든 뒤에는 바꾸지 못한다
    name: text(20, 1)
    team_id: Annotated[int, Field(ge=1, lt=2**63)] | None = None  # 비우면 전 직원
    is_first: bool = False  # 팀 정책보다 먼저 적용한다. 전 직원 정책만 켤 수 있다
    guard_mode: Mode = "follow"
    guardrail_ids: Annotated[list[int], Field(max_length=200)] = []
    alias_mode: Mode = "follow"
    aliases: Annotated[list[text(100, 1)], Field(max_length=200)] = []
    # 여기부터는 MCP 정책만 정한다. guard_mode는 도구에 보낼 값의 검사다
    tool_mode: Mode = "follow"
    tools: Annotated[dict[RowId, list[text(120, 1)]], Field(max_length=200)] = {}
    result_mode: Mode = "follow"
    result_guardrail_ids: Annotated[list[int], Field(max_length=200)] = []

    @model_validator(mode="after")
    def check(self):
        for mode, chosen in (
            (self.guard_mode, self.guardrail_ids),
            (self.alias_mode, self.aliases),
            (self.result_mode, self.result_guardrail_ids),
        ):
            if (mode == "chosen") != bool(chosen):
                raise ValueError("직접 선택일 때만 한 개 이상 고릅니다")
            if len(chosen) != len(set(chosen)):
                raise ValueError("같은 것을 두 번 골랐습니다")
        self.tools = {
            id_: sorted(set(names)) for id_, names in self.tools.items() if names
        }
        # 도구는 하나도 고르지 않을 수 있다. 그러면 그 팀은 MCP를 쓰지 못한다
        if self.tool_mode != "chosen" and self.tools:
            raise ValueError("직접 선택일 때만 도구를 고릅니다")
        others = (
            (self.tool_mode, self.result_mode)
            if self.kind == "llm"
            else (self.alias_mode,)
        )
        if any(mode != "follow" for mode in others):
            raise ValueError("이 종류의 정책에서 정할 수 없는 설정입니다")
        if self.is_first and self.team_id is not None:
            raise ValueError("우선 적용은 전 직원 정책만 가능합니다")
        return self


class BudgetChange(BaseModel):
    """적용 대상의 예산. 예산 화면과 같은 값이라 정책이 꺼져 있어도 바로 바뀐다."""

    model_config = ConfigDict(extra="forbid")

    monthly_budget_usd: Budget | None = None  # 그 팀만 쓰는 예산
    org_budget_usd: Budget | None = None  # 아래 조직까지 합친 예산
    on_limit: Literal["block", "downgrade", "notify"] | None = None
    low_cost_alias: str | None = None


class PolicyChange(NewPolicy):
    version: int  # 읽었을 때의 값. 그사이 다른 사람이 저장했으면 거절한다
    reason: text(100, 1)
    budget: BudgetChange | None = None  # 바꿀 항목만 보낸다


class Order(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ids: Annotated[list[int], Field(min_length=1, max_length=1000)]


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
    kind: Kind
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
    tool_mode: Mode
    tools: dict[int, list[str]]  # 서버 번호마다 고른 도구
    result_mode: Mode
    result_guardrails: list[Rail]
    version: int
    updated_at: datetime


class Applied(BaseModel):
    """팀 하나에 지금 적용되는 정책"""

    team_id: int
    team: str
    policy_ids: list[int]  # 먼저 확인하는 순서
    guard_policy_id: int  # 가드레일을 정한 정책
    alias_policy_id: int | None  # 사용 모델을 정한 정책
    tool_policy_id: int | None  # MCP 도구를 정한 정책
    result_policy_id: int | None  # MCP 결과 검사를 정한 정책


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


def read(
    conn: Connection, policy_id: int | None = None, kind: Kind | None = None
) -> list[Policy]:
    """팀마다 모아서 돌려준다. 전 직원이 맨 위이고, 그 안에서 기본 정책이 맨 아래다."""
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT p.*, t.name AS team,
                rails.*,
                COALESCE((
                    SELECT jsonb_object_agg(server_id, tools)
                    FROM policy_tools WHERE policy_id = p.id
                ), '{}') AS tools,
                ARRAY(SELECT alias FROM policy_aliases
                      WHERE policy_id = p.id ORDER BY alias) AS aliases
            FROM policies p LEFT JOIN teams t ON t.id = p.team_id, LATERAL (
                SELECT COALESCE(jsonb_agg(rail) FILTER (WHERE NOT is_result), '[]')
                           AS guardrails,
                       COALESCE(jsonb_agg(rail) FILTER (WHERE is_result), '[]')
                           AS result_guardrails
                FROM (
                    SELECT m.is_result,
                           jsonb_build_object('id', g.id, 'name', g.name) AS rail
                    FROM policy_guardrails m JOIN guardrails g ON g.id = m.guardrail_id
                    WHERE m.policy_id = p.id ORDER BY g.id
                ) chosen
            ) rails
            WHERE (%(id)s::bigint IS NULL OR p.id = %(id)s)
              AND (%(kind)s::text IS NULL OR p.kind = %(kind)s)
            ORDER BY p.team_id IS NOT NULL,
                min(p.list_order) OVER (PARTITION BY p.team_id) NULLS LAST, t.name,
                p.is_base, p.list_order NULLS LAST, p.is_first DESC, p.id
            """,
            {"id": policy_id, "kind": kind},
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


def label(policy: Policy | NewPolicy) -> str:
    """기록에 적을 이름. 같은 이름의 LLM 정책과 헷갈리지 않게 한다"""
    is_plain = policy.kind == "llm" or "MCP" in policy.name.upper()
    return policy.name if is_plain else f"MCP {policy.name}"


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
    for table in ("policy_guardrails", "policy_aliases", "policy_tools"):
        conn.execute(f"DELETE FROM {table} WHERE policy_id = %s", (policy_id,))
    with conn.cursor() as cur:
        cur.executemany(
            "INSERT INTO policy_guardrails (policy_id, guardrail_id, is_result)"
            " VALUES (%s, %s, %s)",
            [(policy_id, id_, False) for id_ in body.guardrail_ids]
            + [(policy_id, id_, True) for id_ in body.result_guardrail_ids],
        )
        cur.executemany(
            "INSERT INTO policy_aliases (policy_id, alias) VALUES (%s, %s)",
            [(policy_id, alias) for alias in body.aliases],
        )
        cur.executemany(
            "INSERT INTO policy_tools (policy_id, server_id, tools)"
            " VALUES (%s, %s, %s)",
            [(policy_id, id_, names) for id_, names in body.tools.items()],
        )


def turn_off_others(
    conn: Connection,
    request: Request,
    policy: Policy,
    team_id: int | None,
    reason: str,
) -> None:
    """같은 대상에 켜져 있던 같은 종류의 정책을 끈다."""
    for (other_id,) in conn.execute(
        """
        UPDATE policies SET is_on = false, version = version + 1, updated_at = now()
        WHERE is_on AND NOT is_base AND id <> %s AND kind = %s
          AND team_id IS NOT DISTINCT FROM %s
        RETURNING id
        """,
        (policy.id, policy.kind, team_id),
    ).fetchall():
        other = label(read(conn, other_id)[0])
        record(conn, request, other_id, other, f"끄기({policy.name} 켜짐)", reason)


def explain(error: errors.IntegrityError) -> HTTPException:
    """저장하지 못한 까닭"""
    if isinstance(error, errors.UniqueViolation):
        return HTTPException(409, "같은 이름 있음")
    return HTTPException(
        409, "지워진 팀, 가드레일, 모델, MCP 서버가 있음. 새로고침 후 다시 선택 필요"
    )


def summarize(before: Policy, after: Policy) -> str:
    """무엇이 바뀌었는지. 바뀐 것이 없으면 빈 글이다."""
    changes = [f"이름({after.name})"] if after.name != before.name else []
    if after.team_id != before.team_id:
        changes.append(f"적용 대상({after.team or ALL})")
    if after.is_first != before.is_first:
        changes.append("우선 적용 " + ("켜기" if after.is_first else "끄기"))
    is_mcp = after.kind == "mcp"
    for name, mode, chosen in (
        ("입력 검사" if is_mcp else "가드레일", "guard_mode", "guardrails"),
        ("사용 모델", "alias_mode", "aliases"),
        ("결과 검사", "result_mode", "result_guardrails"),
        ("도구", "tool_mode", "tools"),
    ):
        if (getattr(before, mode), getattr(before, chosen)) != (
            getattr(after, mode),
            getattr(after, chosen),
        ):
            changes.append(f"{name}({choice_of(after, mode, chosen)})")
    return ", ".join(changes)


LIMIT_WORDS = {"block": "차단", "downgrade": "저비용 모델로 전환", "notify": "알림만"}


def change_budget(
    conn: Connection,
    actor: Actor,
    team_id: int | None,
    body: BudgetChange,
    reason: str,
) -> str:
    """적용 대상의 예산을 바꾸고 무엇을 바꿨는지 돌려준다. 안 바뀌었으면 빈 글이다."""
    changes, values = set_clause(body)
    with conn.cursor(row_factory=dict_row) as cur:
        if team_id is None:
            # 맨 위 조직이 하나일 때만 그 조직의 예산이 회사 전체의 예산이다
            cur.execute("SELECT id FROM teams WHERE parent_id IS NULL")
            tops = cur.fetchall()
            if len(tops) != 1:
                raise HTTPException(
                    400, "맨 위 조직이 여럿이라 예산 화면에서 변경 필요"
                )
            team_id = tops[0]["id"]
        allowed = actor.permissions.get("budget.total", set())
        if actor.role != "admin" and allowed is not None and team_id not in allowed:
            raise HTTPException(403, "이 팀의 예산을 바꿀 권한 없음")
        is_synced = (
            body.monthly_budget_usd is not None or body.org_budget_usd is not None
        ) and check_edit(cur, team_id, "budget", reason)
        cur.execute("SELECT * FROM teams WHERE id = %s FOR UPDATE", (team_id,))
        before = cur.fetchone()
        if before is None:
            raise HTTPException(404, "팀 없음")
        try:
            cur.execute(
                SQL("UPDATE teams SET {} WHERE id = %(id)s").format(changes),
                values | {"id": team_id},
            )
        except errors.CheckViolation as error:
            raise HTTPException(422, "전환할 저비용 모델 선택 필요") from error
        if is_synced:
            note_edit(cur, team_id, "budget", actor, reason)
    words = []
    for name in ("monthly_budget_usd", "org_budget_usd"):
        if name in values and values[name] != before[name]:
            old = "없음" if before[name] is None else f"${before[name].normalize():,f}"
            words.append(f"월 예산({old} → ${values[name].normalize():,f})")
    if any(
        name in values and values[name] != before[name]
        for name in ("on_limit", "low_cost_alias")
    ):
        mode = values.get("on_limit", before["on_limit"])
        words.append(f"예산 초과 시({LIMIT_WORDS[mode]})")
    return ", ".join(words)


def choice_of(policy: Policy, mode: str, chosen: str) -> str:
    if chosen == "tools" and policy.tool_mode == "chosen":
        return f"{sum(map(len, policy.tools.values()))}개 허용"
    picked = [getattr(one, "name", one) for one in getattr(policy, chosen)]
    words = {"follow": "상위 정책 따름", "all": "전체"}
    return words.get(getattr(policy, mode)) or ", ".join(picked)


@router.get("", summary="정책 목록")
def list_policies(kind: Kind = "llm") -> list[Policy]:
    with connect() as conn:
        return read(conn, kind=kind)


@router.put("/order", status_code=204, summary="정책 목록의 순서 바꾸기")
def order_policies(body: Order) -> None:
    """보이는 순서만 바꾼다. 팀의 순서는 그 팀에서 맨 앞에 있는 정책을 따른다."""
    with connect() as conn:
        lock(conn)
        conn.execute(
            """
            UPDATE policies p SET list_order = o.place
            FROM unnest(%s::bigint[]) WITH ORDINALITY o(id, place)
            WHERE p.id = o.id AND NOT p.is_base
            """,
            (body.ids,),
        )


@router.get("/applied", summary="팀별 적용 정책")
def list_applied(kind: Kind = "llm") -> list[Applied]:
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
                            AS alias_policy_id,
                       (array_agg(p.id ORDER BY place)
                            FILTER (WHERE p.tool_mode <> 'follow'))[1]
                            AS tool_policy_id,
                       (array_agg(p.id ORDER BY place)
                            FILTER (WHERE p.result_mode <> 'follow'))[1]
                            AS result_policy_id
                FROM policy_line(t.id, %s) l JOIN policies p ON p.id = l.id
            ) line
            WHERE t.closed_at IS NULL ORDER BY t.name
            """,
            (kind,),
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
                INSERT INTO policies (kind, name, team_id, is_first, guard_mode,
                                      alias_mode, tool_mode, result_mode)
                VALUES (%(kind)s, %(name)s, %(team_id)s, %(is_first)s, %(guard_mode)s,
                        %(alias_mode)s, %(tool_mode)s, %(result_mode)s) RETURNING id
                """,
                body.model_dump(),
            ).fetchone()[0]
            write_choices(conn, policy_id, body)
            record(conn, request, policy_id, label(body), "새로 만듦")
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
            if body.kind != before.kind or (body.kind == "mcp" and body.budget):
                raise HTTPException(400, "이 종류의 정책에서 정할 수 없는 설정")
            modes = (
                (body.guard_mode, body.alias_mode)
                if body.kind == "llm"
                else (body.guard_mode, body.tool_mode, body.result_mode)
            )
            if before.is_base and (
                body.team_id is not None or body.is_first or "follow" in modes
            ):
                raise HTTPException(400, "기본 정책은 모든 설정을 정해야 함")
            if before.is_on and body.team_id != before.team_id:
                turn_off_others(conn, request, before, body.team_id, body.reason)
            conn.execute(
                """
                UPDATE policies
                SET name = %(name)s, team_id = %(team_id)s, is_first = %(is_first)s,
                    guard_mode = %(guard_mode)s, alias_mode = %(alias_mode)s,
                    tool_mode = %(tool_mode)s, result_mode = %(result_mode)s,
                    version = version + 1, updated_at = now()
                WHERE id = %(id)s
                """,
                body.model_dump() | {"id": policy_id},
            )
            write_choices(conn, policy_id, body)
            after = read(conn, policy_id)[0]
            changes = [summarize(before, after)]
            if body.budget:
                changes.append(
                    change_budget(
                        conn,
                        request.state.actor,
                        body.team_id,
                        body.budget,
                        body.reason,
                    )
                )
            summary = ", ".join(filter(None, changes))
            if not summary:
                raise HTTPException(400, "바뀐 내용 없음")
            record(conn, request, policy_id, label(after), summary, body.reason)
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
            turn_off_others(conn, request, policy, policy.team_id, body.reason)
        conn.execute(
            """
            UPDATE policies SET is_on = %s, version = version + 1, updated_at = now()
            WHERE id = %s
            """,
            (body.is_on, policy_id),
        )
        summary = "켜기" if body.is_on else "끄기"
        record(conn, request, policy_id, label(policy), summary, body.reason)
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
        record(conn, request, policy_id, label(found[0]), "삭제", reason)
