"""전사 정책에서 허용한 범위 안에서 예산을 조직끼리 옮긴다.

전사 정책이 정한 조직의 합계는 바뀌지 않는다. 두 조직이 처음 만나는 위 조직부터 위로는 그대로 두고,
그 아래에서 한쪽은 빼고 한쪽은 더한다.
"""

from decimal import Decimal
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from psycopg.rows import dict_row
from pydantic import BaseModel, ConfigDict, Field

from app.auth import Actor, require_admin
from app.db import connect
from app.guardrails import text
from app.org_scope import NONE, Scope, Tree, describe_limit, read_scope, read_tree
from app.synced import lock_teams, note_edit
from app.teams import TeamId

router = APIRouter(
    prefix="/teams/{team_id}/budget-moves",
    dependencies=[Depends(require_admin)],
    tags=["예산과 한도"],
)


class MoveTarget(BaseModel):
    id: int
    name: str
    parent_id: int | None
    can_receive: bool  # 없어진 조직은 보내기만 한다
    monthly_budget_usd: Decimal


class Move(BaseModel):
    model_config = ConfigDict(extra="forbid")

    to_id: Annotated[int, Field(ge=1, lt=2**63)]
    amount_usd: Annotated[Decimal, Field(gt=0, le=1_000_000, decimal_places=6)]
    reason: text(100, 1)


def refusal(tree: Tree, sender: int, receiver: int, scope: Scope, actor: Actor) -> str:
    """옮길 수 없는 까닭. 없으면 빈 글"""
    if not tree.allows(sender, receiver, scope):
        return f"전사 정책에서 예산 이동은 {describe_limit(scope)}"
    if tree.rows[sender]["is_synced"] != tree.rows[receiver]["is_synced"]:
        # 연동 전 조직은 처음 받는 파일의 금액으로 바뀌어 합계가 어긋난다
        return "연동한 조직과 연동 전 조직 사이는 이동 불가"
    _, one, other = tree.changed(sender, receiver)
    allowed = actor.permissions.get("budget.total", set())
    if allowed is not None and not {sender, receiver, *one, *other} <= set(allowed):
        return "두 조직의 예산을 바꿀 권한 없음"
    return ""


@router.get("", summary="예산을 옮길 수 있는 조직")
def list_targets(team_id: TeamId, request: Request) -> list[MoveTarget]:
    """전사 정책의 이동 범위와 조직도를 함께 본다. 보내고 받는 쪽은 같은 조직이다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        scope, tree = read_scope(cur, "budget"), read_tree(cur)
    if team_id not in tree.rows:
        raise HTTPException(404, "팀 없음")
    if scope == NONE:
        return []
    return [
        MoveTarget(**row, can_receive=row["closed_at"] is None)
        for id_, row in tree.rows.items()
        if not refusal(tree, team_id, id_, scope, request.state.actor)
    ]


@router.post("", status_code=204, summary="예산 이동")
def move_budget(team_id: TeamId, body: Move, request: Request) -> None:
    """이 조직의 예산을 다른 조직으로 옮긴다. 다음 요청부터 바로 적용된다."""
    actor = request.state.actor
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 전사 정책 저장과 같은 차례로 잠근다
        scope = read_scope(cur, "budget")
        lock_teams(conn)
        tree = read_tree(cur)
        if team_id not in tree.rows or body.to_id not in tree.rows:
            raise HTTPException(404, "팀 없음")
        if scope == NONE:
            raise HTTPException(409, "전사 정책에서 예산 이동을 허용하지 않음")
        if message := refusal(tree, team_id, body.to_id, scope, actor):
            raise HTTPException(409, message)
        if tree.rows[body.to_id]["closed_at"]:
            raise HTTPException(409, "없어진 조직으로 이동 불가")
        _, minus, plus = tree.changed(team_id, body.to_id)
        sides = (
            (team_id, minus, -body.amount_usd),
            (body.to_id, plus, body.amount_usd),
        )
        for id_, line, amount in sides:
            own = tree.rows[id_]["monthly_budget_usd"] + amount
            if own < 0:
                raise HTTPException(409, "보낼 예산 부족")
            totals = [
                (tree.rows[x]["org_budget_usd"] + amount, x)
                for x in line
                if tree.rows[x]["org_budget_usd"] is not None
            ]
            if any(total < 0 for total, _ in totals):
                raise HTTPException(409, "보내는 쪽 조직 전체 예산 부족")
            if max([own, *(total for total, _ in totals)]) > 1_000_000:
                raise HTTPException(409, "이동 뒤 예산이 1,000,000달러 초과")
            cur.execute(
                "UPDATE teams SET monthly_budget_usd = %s WHERE id = %s", (own, id_)
            )
            cur.executemany(
                "UPDATE teams SET org_budget_usd = %s WHERE id = %s", totals
            )
        for id_ in {team_id, body.to_id, *minus, *plus}:
            if tree.rows[id_]["is_synced"]:
                note_edit(cur, id_, "budget", actor, body.reason)
