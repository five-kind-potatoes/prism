"""전사 정책에서 연동 값으로 고정한 예산과 조직을 조직도의 어느 범위 안에서 옮길 수 있는지."""

from decimal import Decimal
from itertools import chain
from typing import Annotated, Literal

from pydantic import BaseModel, Field

# 0은 이동 안 함, 1부터는 위로 몇 단계 올라간 조직 안인지, COMPANY는 회사 전체.
# 단계로는 회사까지 올라가지 않는다
NONE, COMPANY = 0, 99
Scope = Annotated[int, Field(ge=NONE, le=COMPANY)]


def name_scope(scope: Scope) -> str:
    return {NONE: "이동 안 함", COMPANY: "회사 전체"}.get(scope, f"{scope}단계")


def describe_limit(scope: Scope) -> str:
    """옮길 수 없을 때 어디까지 되는지"""
    if scope == NONE:
        return "허용하지 않음"
    return f"{'' if scope == COMPANY else f'{scope}단계 위 '}조직 안으로 제한"


class Group(BaseModel):
    """서로 옮길 수 있는 조직. 맨 위는 name이고 members는 그 아래다"""

    name: str
    total: Decimal
    members: list[str]


class Example(BaseModel):
    """이 단계가 되어야 옮길 수 있는 두 조직"""

    one: str
    other: str
    parent: str  # one의 위 조직으로 새로 고를 수 있는 곳
    inside: str  # 두 조직이 처음 만나는 위 조직. 없으면 빈 글


class ScopeChoice(BaseModel):
    scope: Scope
    groups: list[Group]
    example: Example | None = None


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
        if scope == NONE or parent is None:
            return False
        if scope == COMPANY:
            return True
        if base is None or base == self.company:
            return False
        line = [x for x in self.line(base) if x != self.company]
        return line[min(scope, len(line)) - 1] in self.line(parent)

    def allows(self, a: int, b: int, scope: Scope) -> bool:
        if a == b or scope == NONE:
            return False
        if scope == COMPANY:
            return True
        meet, one, other = self.changed(a, b)
        if meet is None or meet == self.company:
            return False
        return max(len(one), len(other)) <= scope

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

    def levels(self, id_: int) -> list[list[int]]:
        """아래 조직을 한 단계씩. 처음은 자신이다"""
        found = [[id_]]
        while below := [x for one in found[-1] for x in self.below.get(one, [])]:
            found.append(below)
        return found

    def choices(self) -> list[ScopeChoice]:
        """이 조직도에서 고를 수 있는 범위. 가장 깊은 조직이 회사 바로 아래까지 올라가는 단계까지 있다"""
        # 회사가 없으면 맨 위 조직들이 본부다
        divisions = self.below.get(self.company, [])
        levels = {
            id_: self.levels(id_) for top in divisions for id_ in self.inside(top)
        }
        steps = max((len(found) - 1 for found in levels.values()), default=0)
        found = [ScopeChoice(scope=NONE, groups=[])]
        example = self.example(divisions, levels)
        for step in range(1, min(steps, COMPANY - 1) + 1):
            heads = [
                id_
                for id_, below in levels.items()
                # 위 조직의 범위에 모두 들어 있으면 따로 보이지 않는다
                if len(below) > (1 if id_ in divisions else step)
            ]
            groups = [
                self.group(head, [*chain(*levels[head][1 : step + 1])])
                for head in heads
            ]
            found.append(
                ScopeChoice(scope=step, groups=groups, example=example.get(step))
            )
        if len(self.rows) > 1:
            tops = self.below[None]
            whole = (
                self.group(tops[0], self.inside(tops[0])[1:])
                if len(tops) == 1
                else Group(
                    name="회사 전체",
                    total=sum(map(self.total, tops), Decimal(0)),
                    members=[row["name"] for row in self.rows.values()],
                )
            )
            found.append(
                ScopeChoice(scope=COMPANY, groups=[whole], example=example.get(COMPANY))
            )
        return found

    def group(self, head: int, members: list[int]) -> Group:
        return Group(
            name=self.rows[head]["name"],
            total=self.total(head),
            members=[self.rows[x]["name"] for x in members],
        )

    def example(
        self, divisions: list[int], levels: dict[int, list[list[int]]]
    ) -> dict[Scope, Example]:
        """한 조직을 골라, 단계를 넓힐 때마다 새로 옮길 수 있는 조직을 하나씩 든다"""
        deepest = max((len(levels[top]) for top in divisions), default=0)
        best: dict[Scope, Example] = {}
        # 모든 단계의 예가 나오는 조직을 찾는다. 조직이 많아도 앞의 몇 곳만 본다
        starts = [
            id_
            for top in divisions
            if len(levels[top]) == deepest
            for id_ in levels[top][-1]
        ]
        for start in starts[:50]:
            line = [x for x in self.line(start) if x != self.company]
            made = {}
            for step, head in enumerate([*line[1:], self.company], 1):
                if step < len(line):
                    below = levels[head][1 : step + 1]
                else:  # 다른 본부의 조직
                    step, below = COMPANY, self.across(divisions, levels)
                other = self.pick_other(below, line)
                if other is not None:
                    made[step] = self.make_example(start, other, head)
            if len(made) > len(best):
                best = made
            if len(best) == deepest:
                break
        return best

    def across(self, divisions: list[int], levels: dict) -> list[list[int]]:
        deepest = max(len(levels[top]) for top in divisions)
        return [
            [
                x
                for top in divisions
                for x in (levels[top][depth : depth + 1] or [[]])[0]
            ]
            for depth in range(deepest)
        ]

    def pick_other(self, below: list[list[int]], line: list[int]) -> int | None:
        """깊은 조직부터, 바로 아래의 다른 가지에 있는 조직을 찾는다"""
        for level in reversed(below):
            for id_ in level:
                mine = self.line(id_)
                # 같은 가지면 더 아래에서 먼저 만나므로 이 단계의 예가 아니다
                branch = mine[below.index(level)]
                if branch not in line and not self.rows[id_].get("closed_at"):
                    return id_
        return None

    def make_example(self, one: int, other: int, head: int | None) -> Example:
        above = self.rows[other]["parent_id"]
        return Example(
            one=self.rows[one]["name"],
            other=self.rows[other]["name"],
            parent=self.rows[other if above in (None, head) else above]["name"],
            inside="" if head is None else self.rows[head]["name"],
        )


def read_tree(cur) -> Tree:
    cur.execute(
        "SELECT id, name, parent_id, monthly_budget_usd, org_budget_usd, closed_at,"
        " budget_synced_at IS NOT NULL AS is_synced FROM teams ORDER BY id"
    )
    return Tree(cur.fetchall())


def read_scope(cur, kind: Literal["budget", "org"]) -> Scope:
    cur.execute("SELECT * FROM company_policy FOR SHARE")
    row = cur.fetchone()
    return NONE if row[f"can_edit_{kind}"] else row[f"{kind}_move"]
