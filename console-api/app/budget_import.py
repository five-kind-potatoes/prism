"""조직별 월 예산을 한 번에 올린다. 재무 시스템(SAP 등)에서 정한 금액을 옮길 때 쓴다.

이름으로 찾아 금액만 바꾼다. 파일에 없는 조직과 금액이 빈 줄은 그대로 둔다.
한 줄이라도 틀리면 아무것도 바꾸지 않는다.
"""

import re
from collections import Counter
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from psycopg.rows import dict_row
from pydantic import BaseModel, Field, StringConstraints, TypeAdapter, ValidationError

from app.auth import AllowedTeams, require_admin
from app.db import connect
from app.limits import Budget

router = APIRouter(
    prefix="/budgets/import",
    dependencies=[Depends(require_admin)],
    tags=["예산과 한도"],
)

MAX_ROWS = 1000
Cell = Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)]
BUDGET = TypeAdapter(Budget)


class BudgetRow(BaseModel):
    name: Cell
    budget: Cell = ""  # 달러. "$1,200"처럼 적어도 된다


class Budgets(BaseModel):
    rows: Annotated[list[BudgetRow], Field(min_length=1, max_length=MAX_ROWS)]


class BudgetResult(BaseModel):
    name: str
    status: Literal["changed", "same", "error"]
    message: str = ""


def read_amount(text: str) -> Decimal | None:
    """금액으로 읽을 수 없으면 None이다. 원화처럼 다른 통화는 읽지 않는다."""
    found = re.fullmatch(r"\$? ?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?", text)
    if not found:
        return None
    try:
        return BUDGET.validate_python(text.lstrip("$ ").replace(",", ""))
    except ValidationError:
        return None


def show(amount: Decimal | None) -> str:
    if amount is None:
        return "안 정함"
    text = f"{amount:,.6f}".rstrip("0").rstrip(".")
    return f"${text}"


def plan(
    cur, body: Budgets, editable: list[int] | None, visible: set[int] | None
) -> tuple[list[BudgetResult], dict[str, list[tuple[Decimal, int]]]]:
    """줄마다 어떻게 되는지와, 칸마다 바꿀 (금액, 조직). editable이 None이면 모두 바꾼다."""
    # 화면과 같게, 아래 조직이 있거나 조직 전체 예산을 정한 곳은 조직 전체 예산을 바꾼다
    cur.execute(
        """
        SELECT id, name, monthly_budget_usd, org_budget_usd,
               org_budget_usd IS NOT NULL OR EXISTS (
                   SELECT 1 FROM teams c WHERE c.parent_id = t.id) AS is_org
        FROM teams t
        """
    )
    # 맡지 않은 조직은 있는지 없는지도 알려 주지 않는다
    teams = {row["name"]: row for row in cur if visible is None or row["id"] in visible}
    counts = Counter(row.name for row in body.rows)
    results = []
    changes: dict[str, list[tuple[Decimal, int]]] = {
        "org_budget_usd": [],
        "monthly_budget_usd": [],
    }
    for row in body.rows:
        team = teams.get(row.name)
        status, message = "error", ""
        if not row.name:
            message = "조직명 입력 필요"
        elif counts[row.name] > 1:
            message = "파일 내 조직명 중복"
        elif team is None:
            message = "등록되지 않은 조직" + (
                "" if visible is None else " 또는 맡지 않은 조직"
            )
        elif not row.budget:
            status = "same"
        elif (amount := read_amount(row.budget)) is None:
            message = f"금액 확인 필요: {row.budget}. 0~1,000,000달러의 숫자"
        else:
            column = "org_budget_usd" if team["is_org"] else "monthly_budget_usd"
            before = team[column]
            label = "조직 전체 예산" if team["is_org"] else "팀 예산"
            if amount == before:
                status = "same"
            elif editable is not None and team["id"] not in editable:
                message = f"위 조직에서 정하는 예산. 지금 {show(before)}"
            else:
                status = "changed"
                message = f"{label} {show(before)} → {show(amount)}"
                changes[column].append((amount, team["id"]))
        results.append(BudgetResult(name=row.name, status=status, message=message))
    return results, changes


def visible_teams(request: Request) -> set[int] | None:
    return request.state.actor.permissions.get("budget.view", set())


@router.post("/preview", summary="예산 미리 보기")
def preview_budgets(
    body: Budgets, request: Request, teams: AllowedTeams
) -> list[BudgetResult]:
    """아무것도 바꾸지 않고, 올리면 어떻게 되는지 줄마다 알려 준다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        return plan(cur, body, teams, visible_teams(request))[0]


@router.post("", summary="예산 올리기")
def import_budgets(
    body: Budgets, request: Request, teams: AllowedTeams
) -> list[BudgetResult]:
    """다음 요청부터 바로 적용된다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 미리 본 뒤에 다른 사람이 바꿨을 수 있어, 잠그고 다시 확인한다
        cur.execute("LOCK TABLE teams IN SHARE ROW EXCLUSIVE MODE")
        results, changes = plan(cur, body, teams, visible_teams(request))
        if wrong := sum(result.status == "error" for result in results):
            raise HTTPException(409, f"오류 {wrong}건으로 반영 취소.")
        cur.executemany(
            "UPDATE teams SET org_budget_usd = %s WHERE id = %s",
            changes["org_budget_usd"],
        )
        cur.executemany(
            "UPDATE teams SET monthly_budget_usd = %s WHERE id = %s",
            changes["monthly_budget_usd"],
        )
        return results
