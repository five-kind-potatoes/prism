"""전사 정책에서 연동 값으로 고정한 예산과 조직을 조직도의 어느 범위 안에서 옮길 수 있는지."""

from decimal import Decimal
from itertools import chain
from typing import Annotated, Literal

from pydantic import BaseModel, Field

# 0은 이동 안 함, 1부터는 위로 몇 단계 올라간 조직 안인지, COMPANY는 모든 부서.
# 단계로는 회사까지 올라가지 않는다
NONE, COMPANY = 0, 99
Scope = Annotated[int, Field(ge=NONE, le=COMPANY)]


def name_scope(scope: Scope) -> str:
    return {NONE: "이동 안 함", COMPANY: "모든 부서"}.get(scope, f"{scope}단계")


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
    """같은 위 조직 바로 아래의 두 조직. 이 단계면 두 조직과 그 아래끼리 모두 옮길 수 있다"""

    one: str
    other: str
    has_below: bool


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
        examples = self.examples(divisions, levels)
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
                ScopeChoice(scope=step, groups=groups, example=examples.get(step))
            )
        if len(self.rows) > 1:
            tops = self.below[None]
            whole = (
                self.group(tops[0], self.inside(tops[0])[1:])
                if len(tops) == 1
                else Group(
                    name="모든 부서",
                    total=sum(map(self.total, tops), Decimal(0)),
                    members=[row["name"] for row in self.rows.values()],
                )
            )
            found.append(
                ScopeChoice(
                    scope=COMPANY, groups=[whole], example=examples.get(COMPANY)
                )
            )
        return found

    def group(self, head: int, members: list[int]) -> Group:
        return Group(
            name=self.rows[head]["name"],
            total=self.total(head),
            members=[self.rows[x]["name"] for x in members],
        )

    def examples(
        self, divisions: list[int], levels: dict[int, list[list[int]]]
    ) -> dict[Scope, Example]:
        """1단계는 맨 아래 조직끼리, 한 단계 넓힐 때마다 한 층 위 조직끼리. 모든 부서는 본부끼리"""
        deepest = max((len(levels[top]) for top in divisions), default=0)
        best: dict[Scope, tuple[int, int]] = {}
        # 가장 깊은 조직에서 올라가야 두 조직의 아래가 모두 그 단계 안에 든다
        starts = [
            id_
            for top in divisions
            if len(levels[top]) == deepest
            for id_ in levels[top][-1]
        ]
        for start in starts:
            line = [x for x in self.line(start) if x != self.company]
            made = {}
            for step, one in enumerate(line, 1):
                other = self.pick_sibling(one, levels)
                if other is not None:
                    made[COMPANY if one == line[-1] else step] = (one, other)
            if len(made) > len(best):
                best = made
            if len(best) == deepest:
                break
        return {
            step: Example(
                one=self.rows[one]["name"],
                other=self.rows[other]["name"],
                has_below=one in self.below or other in self.below,
            )
            for step, (one, other) in best.items()
        }

    def pick_sibling(self, one: int, levels: dict) -> int | None:
        """위 조직이 같은 다른 조직. 아래로 같은 층까지 있는 조직을 먼저 고른다"""
        found = [
            x
            for x in self.below[self.rows[one]["parent_id"]]
            if x != one and not self.rows[x].get("closed_at")
        ]
        return max(found, key=lambda x: len(levels[x]), default=None)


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
