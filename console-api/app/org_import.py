"""조직도를 한 번에 올린다. 조직 코드로 찾아, 없으면 등록하고 있으면 이름과 위 조직을 고친다.

이름이 바뀌어도 같은 조직이라 예산, 키, 사용 기록이 이어진다.
올린 조직은 인사 시스템에서 받은 것으로 보고, 콘솔에서 바꾸지 못하게 한다.
전에 받았는데 이번 파일에서 빠진 조직은 알려 주고, 확인한 것만 없어진 조직으로 표시한다.
한 줄이라도 틀리면 아무것도 바꾸지 않는다.
"""

import uuid
from collections import Counter
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException
from psycopg.rows import dict_row
from pydantic import BaseModel, Field, StringConstraints, TypeAdapter, ValidationError

from app.auth import require_admin
from app.db import connect
from app.org_scope import Tree, read_scope
from app.synced import drop_same, edited_teams, find_loop
from app.teams import Name

# 위 조직을 바꾸면 본부와 회사의 예산에서 빠져나갈 수 있어 전체 관리자만 할 수 있다
router = APIRouter(
    prefix="/teams/import", dependencies=[Depends(require_admin)], tags=["팀"]
)

MAX_ROWS = 1000
Cell = Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)]
NAME = TypeAdapter(Name)
CODE = TypeAdapter(
    Annotated[str, StringConstraints(max_length=50, pattern=r"^[^\s\x00-\x1f]+$")]
)
# 조직을 가리키는 값. 이미 있으면 번호, 이번에 등록하면 조직 코드다
Key = int | str


class OrgRow(BaseModel):
    code: Cell
    name: Cell
    parent: Cell = ""  # 위 조직의 코드. 비어 있으면 맨 위 조직이다


class OrgChart(BaseModel):
    rows: Annotated[list[OrgRow], Field(min_length=1, max_length=MAX_ROWS)]
    # 파일에서 빠진 조직 가운데 없어진 것으로 확인한 조직의 번호
    gone: Annotated[list[int], Field(max_length=10000)] = []


class OrgResult(BaseModel):
    name: str
    code: str
    status: Literal["new", "changed", "same", "error", "missing"]
    message: str = ""
    id: int | None = None  # missing일 때 조직 번호
    needs_check: bool = False  # 예산 파일을 다시 올려야 본부 예산이 맞는다


class Plan(BaseModel):
    results: list[OrgResult] = []
    keys: list[Key] = []  # 줄마다 가리키는 조직
    parents: list[Key | None] = []
    renamed: dict[int, str] = {}  # 같은 이름을 새 조직에 내주는 이전 조직
    edited: set[int] = set()  # 관리자가 위 조직을 고쳐, 파일을 올려도 그대로 두는 조직
    dropped: set[int] = set()  # 고쳤지만 이동 범위를 벗어나 연동 값으로 돌리는 조직


def is_loop(key: Key, parents: dict[Key, Key | None]) -> bool:
    """위로 따라가다 자신에게 돌아오는지"""
    seen = set()
    above = parents.get(key)
    while above is not None and above not in seen:
        if above == key:
            return True
        seen.add(above)
        above = parents.get(above)
    return False


def is_valid(adapter: TypeAdapter, value: str) -> bool:
    try:
        adapter.validate_python(value)
    except ValidationError:
        return False
    return True


def plan(cur, chart: OrgChart) -> Plan:
    cur.execute(
        """
        SELECT id, code, name, parent_id AS now_parent_id,
               CASE WHEN hr_synced_at IS NULL THEN parent_id
                    ELSE synced_parent_id END AS parent_id, hr_synced_at, closed_at,
               (SELECT count(*) FROM login_accounts a
                WHERE a.team_id = t.id AND a.left_at IS NULL) AS people
        FROM teams t ORDER BY id
        """
    )
    orgs = {row["id"]: row for row in cur}
    by_code = {org["code"]: org["id"] for org in orgs.values() if org["code"]}
    # 코드가 없던 조직은 처음 한 번만 이름으로 찾아 코드를 붙인다
    by_name = {org["name"]: org["id"] for org in orgs.values() if not org["code"]}
    keys = [by_code.get(r.code, by_name.get(r.name, r.code)) for r in chart.rows]
    listed = set(keys)
    in_file = {row.code: key for row, key in zip(chart.rows, keys, strict=True)}

    names: dict[Key, str] = {id_: org["name"] for id_, org in orgs.items()}
    names |= {key: row.name for row, key in zip(chart.rows, keys, strict=True)}
    after: dict[Key, Key | None] = {id_: org["parent_id"] for id_, org in orgs.items()}
    # 위 조직이 파일의 아래쪽에 있어도 된다. 모르는 코드는 아래에서 거부한다
    parents = [in_file.get(row.parent, by_code.get(row.parent)) for row in chart.rows]
    after |= dict(zip(keys, parents, strict=True))
    edited = edited_teams(cur, "org")
    cur.execute("SELECT can_edit_org FROM company_policy")
    if not cur.fetchone()["can_edit_org"]:
        # 새 조직도에서 이동 범위를 벗어난 것은 파일대로 돌린다
        scope = read_scope(cur, "org")
        tree = Tree([{"id": key, "parent_id": above} for key, above in after.items()])
        dropped = {
            id_
            for id_ in edited
            if not tree.allows_parent(after[id_], orgs[id_]["now_parent_id"], scope)
        }
        edited -= dropped
    else:
        dropped = set()
    kept = after | {id_: orgs[id_]["now_parent_id"] for id_ in edited}
    conflicts = find_loop(kept)

    # 없어진 조직의 이름을 새 조직이 이어받을 수 있다. 이전 조직의 이름 뒤에 코드를 붙인다
    wanted = {row.name for row in chart.rows}
    renamed = {
        org["id"]: f"{org['name'][:40]} ({org['code']})"
        for org in orgs.values()
        if org["code"] and org["id"] not in listed and org["name"] in wanted
    }
    codes = Counter(row.code for row in chart.rows)
    counts = Counter(row.name for row in chart.rows)
    results = []
    for row, key, parent in zip(chart.rows, keys, parents, strict=True):
        before = orgs.get(key) if isinstance(key, int) else None
        status, message, needs_check = "error", "", False
        if not is_valid(CODE, row.code):
            message = "조직 코드 확인 필요. 띄어쓰기 없이 1~50자"
        elif not is_valid(NAME, row.name):
            message = "조직명 확인 필요. 1~100자"
        elif codes[row.code] > 1:
            message = "파일 내 조직 코드 중복"
        elif counts[row.name] > 1:
            message = "파일 내 조직명 중복"
        elif row.parent == row.code:
            message = "자신은 위 조직으로 지정 불가"
        elif row.parent and parent is None:
            message = f"등록되지 않은 위 조직 코드: {row.parent}"
        elif is_loop(key, after):
            message = "아래 조직은 위 조직으로 지정 불가"
        elif key in conflicts:
            message = "관리자가 고친 위 조직과 맞지 않음. 전사 정책에서 되돌린 뒤 가능"
        elif before is None:
            status, needs_check = "new", True
            message = f"위 조직 {names.get(parent, '없음')}"
        else:
            parts = []
            if before["name"] != row.name:
                parts.append(f"이름 {before['name']} → {row.name}")
            if before["parent_id"] != parent:
                needs_check = True
                old = orgs.get(before["parent_id"], {}).get("name", "없음")
                parts.append(f"위 조직 {old} → {names.get(parent, '없음')}")
            if before["code"] is None:
                parts.append(f"조직 코드 {row.code} 연결")
            if before["closed_at"]:
                parts.append("다시 사용")
            if before["hr_synced_at"] is None:  # 처음 받으면 값이 같아도 잠긴다
                parts.append("이제 파일로만 변경")
            status = "changed" if parts else "same"
            if key in edited:
                parts.append("관리자가 고친 위 조직 유지")
            message = ", ".join(parts)
        results.append(
            OrgResult(
                name=row.name,
                code=row.code,
                status=status,
                message=message,
                needs_check=needs_check,
            )
        )
    for org in orgs.values():
        if org["hr_synced_at"] and not org["closed_at"] and org["id"] not in listed:
            results.append(
                OrgResult(
                    name=org["name"],
                    code=org["code"] or "",
                    status="missing",
                    message=f"소속 직원 {org['people']}명" if org["people"] else "",
                    id=org["id"],
                    needs_check=True,
                )
            )
    return Plan(
        results=results,
        keys=keys,
        parents=parents,
        renamed=renamed,
        edited=edited,
        dropped=dropped,
    )


@router.post("/preview", summary="조직도 미리 보기")
def preview_chart(body: OrgChart) -> list[OrgResult]:
    """아무것도 바꾸지 않고, 올리면 어떻게 되는지 줄마다 알려 준다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        return plan(cur, body).results


@router.post("", summary="조직도 올리기")
def import_chart(body: OrgChart) -> list[OrgResult]:
    """이번 달에 쓴 금액도 새 위 조직의 합계로 옮겨진다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 미리 본 뒤에 다른 사람이 바꿨을 수 있어, 잠그고 다시 확인한다
        cur.execute("LOCK TABLE teams IN SHARE ROW EXCLUSIVE MODE")
        todo = plan(cur, body)
        if wrong := sum(result.status == "error" for result in todo.results):
            raise HTTPException(409, f"오류 {wrong}건으로 등록 취소.")
        ids = {key: key for key in todo.keys if isinstance(key, int)}
        # 두 조직의 이름을 서로 바꿔도 겹치지 않게 먼저 비켜 둔다
        cur.executemany(
            "UPDATE teams SET name = %s WHERE id = %s",
            [(str(uuid.uuid4()), id_) for id_ in [*ids, *todo.renamed]],
        )
        cur.executemany(
            "UPDATE teams SET name = %s WHERE id = %s",
            [(name, id_) for id_, name in todo.renamed.items()],
        )
        for row, key in zip(body.rows, todo.keys, strict=True):
            if key in ids:
                cur.execute(
                    "UPDATE teams SET name = %s, code = %s WHERE id = %s",
                    (row.name, row.code, key),
                )
            else:
                cur.execute(
                    "INSERT INTO teams (name, code) VALUES (%s, %s) RETURNING id",
                    (row.name, row.code),
                )
                ids[key] = cur.fetchone()["id"]
        # 위 조직이 이번에 등록한 조직일 수 있어 모두 등록한 뒤에 잇는다
        cur.executemany(
            "UPDATE teams SET synced_parent_id = %(parent)s, hr_synced_at = now(),"
            " parent_id = CASE WHEN %(is_kept)s THEN parent_id ELSE %(parent)s END,"
            " closed_at = NULL WHERE id = %(id)s",
            [
                {
                    # 파일에 없는 조직이 위 조직이면 이미 번호다
                    "parent": ids.get(parent, parent),
                    "is_kept": key in todo.edited,
                    "id": ids[key],
                }
                for key, parent in zip(todo.keys, todo.parents, strict=True)
            ],
        )
        # 파일에 없는 조직도 돌린다
        cur.execute(
            "UPDATE teams SET parent_id = synced_parent_id WHERE id = ANY(%s)",
            (list(todo.dropped),),
        )
        drop_same(cur, "org")
        missing = {r.id: r for r in todo.results if r.status == "missing"}
        gone = [id_ for id_ in missing if id_ in body.gone]
        cur.execute("UPDATE teams SET closed_at = now() WHERE id = ANY(%s)", (gone,))
        for id_, result in missing.items():
            result.message = "없어진 조직으로 표시" if id_ in gone else "그대로 둠"
        return todo.results
