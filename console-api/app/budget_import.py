"""조직별 월 예산을 한 번에 올린다. 재무 시스템(SAP 등)에서 정한 금액을 옮길 때 쓴다.

조직 코드로 찾아 금액을 바꾸고(코드 칸이 없으면 이름으로 찾는다), 콘솔에서 손으로 바꾸지 못하게 잠근다. 다시 올리면 바뀐다.
파일에 없는 조직과 금액이 빈 줄은 그대로 둔다. 없어진 조직의 예산만 0으로 돌려
본부의 직속 예산이 맞게 한다. 한 줄이라도 틀리면 아무것도 바꾸지 않는다.
"""

import re
from collections import Counter
from dataclasses import dataclass, replace
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException
from psycopg.rows import dict_row
from pydantic import BaseModel, Field, StringConstraints, TypeAdapter, ValidationError

from app.auth import require_admin
from app.db import connect
from app.limits import Budget
from app.synced import drop_same, edited_teams

router = APIRouter(
    prefix="/budgets/import",
    dependencies=[Depends(require_admin)],
    tags=["예산과 한도"],
)

MAX_ROWS = 1000
KEPT = "관리자가 고친 값 유지"
MOVED = "조직 간 이동 금액 유지"
Cell = Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)]
BUDGET = TypeAdapter(Budget)


class BudgetRow(BaseModel):
    code: Cell = ""  # 조직 코드. 있으면 조직명은 보지 않는다
    name: Cell = ""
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


@dataclass
class Org:
    """조직 하나의 예산. 올리기 전과 올린 뒤에 하나씩 쓴다."""

    id: int
    parent_id: int | None
    own: Decimal  # monthly_budget_usd. 아래 조직이 있으면 직속 예산이다
    total: Decimal | None  # org_budget_usd
    is_org: bool  # 화면과 같게, 아래 조직이 있거나 조직 전체 예산을 정한 곳
    is_synced: bool
    is_closed: bool  # 조직도에서 없어진 조직
    # 받은 값에서 달라진 만큼. 합계를 고정했으면 새로 받은 값에도 그대로 더한다
    own_moved: Decimal
    total_moved: Decimal

    @property
    def amount(self) -> Decimal | None:
        return self.total if self.is_org else self.own


def read_orgs(cur) -> dict[str, Org]:
    """전에 받은 조직은 관리자가 고친 값이 아니라 받은 값으로 계산한다."""
    cur.execute(
        """
        SELECT name, id, parent_id, own, total, total IS NOT NULL OR EXISTS (
                   SELECT 1 FROM teams c WHERE c.parent_id = t.id) AS is_org,
               budget_synced_at IS NOT NULL AS is_synced,
               closed_at IS NOT NULL AS is_closed,
               monthly_budget_usd - own AS own_moved,
               COALESCE(org_budget_usd - total, 0) AS total_moved
        FROM teams t, LATERAL (
            SELECT CASE WHEN budget_synced_at IS NULL THEN monthly_budget_usd
                        ELSE synced_monthly_usd END AS own,
                   CASE WHEN budget_synced_at IS NULL THEN org_budget_usd
                        ELSE synced_org_usd END AS total
        ) budget
        """
    )
    return {row.pop("name"): Org(**row) for row in cur}


def is_total_fixed(cur) -> bool:
    """이동만 할 수 있어 합계가 받은 값 그대로인지"""
    cur.execute(
        "SELECT NOT can_edit_budget OR budget_move < 100 AS x FROM company_policy"
    )
    return cur.fetchone()["x"]


def find_names(cur, body: Budgets) -> Budgets:
    """조직 코드를 적은 줄은 지금 등록된 이름으로 바꾼다."""
    cur.execute("SELECT code, name FROM teams WHERE code IS NOT NULL")
    names = {row["code"]: row["name"] for row in cur}
    return Budgets(
        rows=[
            row.model_copy(
                update={"name": names.get(row.code, f"{row.name} ({row.code})".strip())}
            )
            if row.code
            else row
            for row in body.rows
        ]
    )


def given(org: Org, children: dict[int | None, list[Org]]) -> Decimal:
    """바로 아래 조직에 준 예산의 합계. 예산을 정하지 않은 조직은 그 아래를 더한다."""
    return sum(
        (
            child.own + given(child, children)
            if child.is_org and child.total is None
            else child.amount
            for child in children.get(org.id, [])
        ),
        Decimal(0),
    )


def moved(org: Org, children: dict[int | None, list[Org]]) -> Decimal:
    """이 조직 전체에서 이동한 금액. 조직 전체 예산이 없으면 직속과 아래 조직을 더한다."""
    if org.total is not None:
        return org.total_moved
    below = (moved(child, children) for child in children.get(org.id, []))
    return org.own_moved + sum(below, Decimal(0))


def plan(cur, body: Budgets) -> tuple[list[BudgetResult], list[Org]]:
    """줄마다 어떻게 되는지와, 새 값으로 저장할 조직"""
    before = read_orgs(cur)
    after = {name: replace(org) for name, org in before.items()}
    counts = Counter(row.name for row in body.rows)
    errors: dict[str, str] = {}
    teams: dict[int | None, list[Org]] = {}
    for org in before.values():
        teams.setdefault(org.parent_id, []).append(org)
    for row in body.rows:
        org = after.get(row.name)
        if not row.name:
            errors[row.name] = "조직 코드나 조직명 입력 필요"
        elif counts[row.name] > 1:
            errors[row.name] = "파일 내 조직 중복"
        elif org is None:
            errors[row.name] = "등록되지 않은 조직. 조직도 먼저 올리기"
        elif not row.budget:
            continue
        elif (amount := read_amount(row.budget)) is None:
            errors[row.name] = f"금액 확인 필요: {row.budget}. 0~1,000,000달러의 숫자"
        else:
            org.is_synced = True
            if org.is_org:
                org.total = amount
                # 팀이 새로 생긴 과는 월 예산에서 이동한 만큼을 전체 예산에도 옮긴다
                org.total_moved = moved(before[row.name], teams)
            else:
                org.own = amount

    # 받은 조직 전체 예산에서 아래 조직에 준 것을 뺀 나머지가 직속 예산이다
    children: dict[int | None, list[Org]] = {}
    for org in after.values():
        children.setdefault(org.parent_id, []).append(org)
    names = {org.id: name for name, org in after.items()}
    listed = {row.name for row in body.rows}
    # 고친 예산이 없는 본부는 건드리지 않는다. 한 번 어긋난 본부 때문에 다른 본부까지 막히지 않게 한다
    touched = {name for row in body.rows if row.budget and (name := row.name) in after}
    closed = [
        name
        for name, org in after.items()
        if org.is_closed and name not in listed and not children.get(org.id)
        if org.is_synced and org.amount
    ]
    for name in closed:
        org = after[name]
        org.own, org.total = Decimal(0), None if org.total is None else Decimal(0)
    touched |= set(closed)
    for name in list(touched):
        above = after[name].parent_id
        while above and names[above] not in touched:
            touched.add(names[above])
            above = after[names[above]].parent_id
    for name in touched:
        org = after[name]
        if not (org.is_org and org.is_synced and org.total is not None):
            continue
        org.own = org.total - given(org, children)
        if org.own < 0:
            message = (
                f"{name} 예산 {show(org.total)}보다"
                f" 아래 조직의 합계가 {show(-org.own)} 많음"
            )
            # 본부가 파일에 없으면, 고친 아래 조직의 줄에 적는다
            wrong = [name] if name in listed else find_below(org, children, names)
            for each in wrong:
                if each in listed:
                    errors.setdefault(each, message)

    kept = edited_teams(cur, "budget")
    is_fixed = is_total_fixed(cur)
    for name in touched if is_fixed else ():
        org = after[name]
        if org.own + org.own_moved < 0 or (org.total or 0) + org.total_moved < 0:
            # 파일에 없는 조직이면, 금액을 바꾼 아래 조직의 줄에 적는다
            below = find_below(org, children, names)
            wrong = [name] if name in listed else [x for x in below if x in listed]
            for each in wrong or list(listed):
                errors.setdefault(
                    each,
                    f"{name}에서 이동한 금액이 새 예산보다 많음. 이동 되돌리기 필요",
                )
    results = []
    for row in body.rows:
        if row.name in errors:
            result = ("error", errors[row.name])
        elif not row.budget or before[row.name] == after[row.name]:
            result = ("same", "")
        else:
            result = ("changed", describe(before[row.name], after[row.name], children))
        if result[0] != "error" and row.name in after and after[row.name].id in kept:
            result = (
                result[0],
                f"{result[1]}, {MOVED if is_fixed else KEPT}".removeprefix(", "),
            )
        results.append(BudgetResult(name=row.name, status=result[0], message=result[1]))
    for name in closed:
        message = f"없어진 조직, {show(before[name].amount)} → $0"
        results.append(BudgetResult(name=name, status="changed", message=message))
    return results, [after[name] for name in touched if before[name] != after[name]]


def find_below(org: Org, children: dict, names: dict[int, str]) -> list[str]:
    below = []
    for child in children.get(org.id, []):
        below += [names[child.id], *find_below(child, children, names)]
    return below


def describe(before: Org, after: Org, children: dict) -> str:
    label = "조직 전체 예산" if after.is_org else "팀 예산"
    if before.amount == after.amount:
        parts = [f"{label} {show(after.amount)} 그대로"]
    else:
        parts = [f"{label} {show(before.amount)} → {show(after.amount)}"]
    if after.is_org and after.id in children:
        parts.append(f"직속 {show(after.own)}")
    if not before.is_synced:
        parts.append("이제 파일로만 변경")
    return ", ".join(parts)


@router.post("/preview", summary="예산 미리 보기")
def preview_budgets(body: Budgets) -> list[BudgetResult]:
    """아무것도 바꾸지 않고, 올리면 어떻게 되는지 줄마다 알려 준다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        return plan(cur, find_names(cur, body))[0]


@router.post("", summary="예산 올리기")
def import_budgets(body: Budgets) -> list[BudgetResult]:
    """다음 요청부터 바로 적용된다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 미리 본 뒤에 다른 사람이 바꿨을 수 있어, 잠그고 다시 확인한다
        cur.execute("LOCK TABLE teams IN SHARE ROW EXCLUSIVE MODE")
        body = find_names(cur, body)
        results, changes = plan(cur, body)
        if wrong := sum(result.status == "error" for result in results):
            raise HTTPException(409, f"오류 {wrong}건으로 반영 취소.")
        edited, is_fixed = edited_teams(cur, "budget"), is_total_fixed(cur)
        cur.executemany(
            "UPDATE teams SET synced_monthly_usd = %s, synced_org_usd = %s"
            " WHERE id = %s",
            [(org.own, org.total, org.id) for org in changes],
        )
        # 관리자가 고친 예산은 그대로 둔다. 전사 정책 화면에서 받은 값과 비교한다
        cur.executemany(
            "UPDATE teams SET monthly_budget_usd = %s, org_budget_usd = %s"
            " WHERE id = %s",
            [
                (
                    org.own + org.own_moved,
                    None if org.total is None else org.total + org.total_moved,
                    org.id,
                )
                if org.id in edited
                else (org.own, org.total, org.id)
                for org in changes
                if org.id not in edited or is_fixed
            ],
        )
        # 금액이 그대로여도 이번에 받은 것이다
        cur.execute(
            "UPDATE teams SET budget_synced_at = now() WHERE name = ANY(%s)",
            ([row.name for row in body.rows if row.budget],),
        )
        drop_same(cur, "budget")
        return results
