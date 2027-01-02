"""전사 정책에서 연동 값으로 고정한 예산과 조직을 조직도의 어느 범위 안에서 옮길 수 있는지."""

from decimal import Decimal
from typing import Literal

from pydantic import BaseModel

Scope = Literal["none", "parent", "division", "company"]
# 넓은 차례
SCOPES: tuple[Scope, ...] = ("none", "parent", "division", "company")
WHERE = {
    "parent": "바로 위 조직",
    "division": "본부",
    "company": "회사",
}


class Group(BaseModel):
    """합계를 지키는 조직 하나와 그 안에서 옮길 수 있는 조직"""

    name: str
    total: Decimal
    members: list[str]


class ScopeChoice(BaseModel):
    scope: Scope
    groups: list[Group]


class Tree:
    """조직도. 아래 조직이 있는 맨 위 조직이 하나면 그 조직을 회사로 본다."""

    def __init__(self, rows: list[dict]):
        self.rows = {row["id"]: row for row in rows}
        self.below: dict[int | None, list[int]] = {}
        for row in rows:
            self.below.setdefault(row["parent_id"], []).append(row["id"])
        tops = [id_ for id_ in self.below.get(None, []) if id_ in self.below]
        self.company = tops[0] if len(tops) == 1 else None

    def line(self, id_: int) -> list[int]:
        """자신부터 맨 위 조직까지"""
        found = [id_]
        # 아직 확인하지 않은 조직도 파일은 물고 돌 수 있다
        while (above := self.rows[found[-1]]["parent_id"]) not in (None, *found):
            found.append(above)
        return found

    def changed(self, a: int, b: int) -> tuple[int | None, list[int], list[int]]:
        """처음 만나는 위 조직과, 그보다 아래라 합계가 달라지는 양쪽의 조직"""
        one, other = self.line(a), self.line(b)
        meet = next((id_ for id_ in one if id_ in other), None)
        if meet is None:
            return None, one, other
        return meet, one[: one.index(meet)], other[: other.index(meet)]

    def allows_parent(self, base: int | None, parent: int | None, scope: Scope) -> bool:
        """위 조직을 parent로 바꿔도 되는지. base는 연동 값이고, 범위는 거기서부터 잰다"""
        if scope == "none" or parent is None:
            return False
        if scope == "company":
            return True
        if base is None or base == self.company:
            return False
        line = [x for x in self.line(base) if x != self.company]
        return (base if scope == "parent" else line[-1]) in self.line(parent)

    def allows(self, a: int, b: int, scope: Scope) -> bool:
        if a == b or scope == "none":
            return False
        if scope == "company":
            return True
        meet, one, other = self.changed(a, b)
        if meet is None or meet == self.company:
            return False
        return scope == "division" or max(len(one), len(other)) <= 1

    def inside(self, id_: int) -> list[int]:
        return [
            id_,
            *(x for child in self.below.get(id_, []) for x in self.inside(child)),
        ]

    def total(self, id_: int) -> Decimal:
        row = self.rows[id_]
        if row["org_budget_usd"] is not None:
            return row["org_budget_usd"]
        below = self.below.get(id_, [])
        return row["monthly_budget_usd"] + sum(map(self.total, below))

    def choices(self) -> list[ScopeChoice]:
        """이 조직도에서 뜻이 다른 범위만 보낸다. 예: 본부 아래에 팀만 있으면 parent는 division과 같다"""

        def groups(heads: list[int], is_deep: bool) -> list[Group]:
            return [
                Group(
                    name=self.rows[head]["name"],
                    total=self.total(head),
                    members=[
                        self.rows[x]["name"]
                        for x in (
                            self.inside(head)[1:] if is_deep else self.below[head]
                        )
                    ],
                )
                for head in heads
                if head in self.below
            ]

        divisions = self.below.get(self.company, [])
        parents = [
            id_
            for top in divisions
            for id_ in self.inside(top)
            if id_ in self.below and id_ != self.company
        ]
        found = [ScopeChoice(scope="none", groups=[])]
        by_division = groups(divisions, True)
        by_parent = groups(parents, False)
        if by_parent != by_division:
            found.append(ScopeChoice(scope="parent", groups=by_parent))
        if by_division:
            found.append(ScopeChoice(scope="division", groups=by_division))
        if len(self.rows) > 1:
            tops = self.below[None]
            whole = (
                Group(
                    name=self.rows[tops[0]]["name"],
                    total=self.total(tops[0]),
                    members=[self.rows[x]["name"] for x in self.inside(tops[0])[1:]],
                )
                if len(tops) == 1
                else Group(
                    name="회사 전체",
                    total=sum(map(self.total, tops), Decimal(0)),
                    members=[row["name"] for row in self.rows.values()],
                )
            )
            found.append(ScopeChoice(scope="company", groups=[whole]))
        return found


def read_tree(cur) -> Tree:
    cur.execute(
        "SELECT id, name, parent_id, monthly_budget_usd, org_budget_usd, closed_at,"
        " budget_synced_at IS NOT NULL AS is_synced FROM teams ORDER BY id"
    )
    return Tree(cur.fetchall())


def read_scope(cur, kind: Literal["budget", "org"]) -> Scope:
    cur.execute("SELECT * FROM company_policy FOR SHARE")
    row = cur.fetchone()
    return "none" if row[f"can_edit_{kind}"] else row[f"{kind}_move"]
