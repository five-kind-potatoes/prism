"""조직도를 한 번에 올린다. 이름으로 찾아, 없으면 등록하고 있으면 위 조직만 고친다.

올린 조직의 이름과 위 조직은 인사 시스템에서 받은 것으로 보고, 콘솔에서 바꾸지 못하게 한다.
파일에 없는 조직은 건드리지 않는다. 한 줄이라도 틀리면 아무것도 바꾸지 않는다.
"""

from collections import Counter
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException
from psycopg.rows import dict_row
from pydantic import BaseModel, Field, StringConstraints, TypeAdapter, ValidationError

from app.auth import require_admin
from app.db import connect
from app.teams import Name

# 위 조직을 바꾸면 본부와 회사의 예산에서 빠져나갈 수 있어 전체 관리자만 할 수 있다
router = APIRouter(
    prefix="/teams/import", dependencies=[Depends(require_admin)], tags=["팀"]
)

MAX_ROWS = 1000
Cell = Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)]
NAME = TypeAdapter(Name)


class OrgRow(BaseModel):
    name: Cell
    parent: Cell = ""  # 비어 있으면 맨 위 조직이다


class OrgChart(BaseModel):
    rows: Annotated[list[OrgRow], Field(min_length=1, max_length=MAX_ROWS)]


class OrgResult(BaseModel):
    name: str
    status: Literal["new", "changed", "same", "error"]
    message: str = ""


def is_loop(name: str, parents: dict[str, str | None]) -> bool:
    """위로 따라가다 자신에게 돌아오는지"""
    seen = set()
    above = parents.get(name)
    while above and above not in seen:
        if above == name:
            return True
        seen.add(above)
        above = parents.get(above)
    return False


def plan(cur, chart: OrgChart) -> list[OrgResult]:
    cur.execute(
        "SELECT t.name, p.name AS parent, t.hr_synced_at FROM teams t"
        " LEFT JOIN teams p ON p.id = t.parent_id"
    )
    found = cur.fetchall()
    before = {row["name"]: row["parent"] for row in found}
    synced = {row["name"] for row in found if row["hr_synced_at"]}
    counts = Counter(row.name for row in chart.rows)
    # 파일대로 바꾼 뒤의 조직도. 위 조직이 파일의 아래쪽에 있어도 된다
    after = before | {row.name: row.parent or None for row in chart.rows}

    results = []
    for row in chart.rows:
        parent = row.parent or None
        status, message = "error", ""
        try:
            NAME.validate_python(row.name)
        except ValidationError:
            message = "조직명 확인 필요. 1~100자"
        if message:
            pass
        elif counts[row.name] > 1:
            message = "파일 내 조직명 중복"
        elif parent == row.name:
            message = "자신은 위 조직으로 지정 불가"
        elif parent and parent not in after:
            message = f"등록되지 않은 위 조직: {parent}"
        elif is_loop(row.name, after):
            message = "아래 조직은 위 조직으로 지정 불가"
        elif row.name not in before:
            status, message = "new", f"위 조직 {parent or '없음'}"
        elif before[row.name] != parent:
            status = "changed"
            message = f"위 조직 {before[row.name] or '없음'} → {parent or '없음'}"
        else:
            status = "same"
        if status in ("changed", "same") and row.name not in synced:
            status = "changed"  # 처음 받으면 값이 같아도 잠긴다
            message = ", ".join(filter(None, [message, "이제 파일로만 변경"]))
        results.append(OrgResult(name=row.name, status=status, message=message))
    return results


@router.post("/preview", summary="조직도 미리 보기")
def preview_chart(body: OrgChart) -> list[OrgResult]:
    """아무것도 바꾸지 않고, 올리면 어떻게 되는지 줄마다 알려 준다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        return plan(cur, body)


@router.post("", summary="조직도 올리기")
def import_chart(body: OrgChart) -> list[OrgResult]:
    """이번 달에 쓴 금액도 새 위 조직의 합계로 옮겨진다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 미리 본 뒤에 다른 사람이 바꿨을 수 있어, 잠그고 다시 확인한다
        cur.execute("LOCK TABLE teams IN SHARE ROW EXCLUSIVE MODE")
        results = plan(cur, body)
        if wrong := sum(result.status == "error" for result in results):
            raise HTTPException(409, f"오류 {wrong}건으로 등록 취소.")
        status = {result.name: result.status for result in results}
        cur.executemany(
            "INSERT INTO teams (name) VALUES (%s)",
            [(row.name,) for row in body.rows if status[row.name] == "new"],
        )
        # 위 조직이 이번에 등록한 조직일 수 있어 모두 등록한 뒤에 잇는다
        cur.executemany(
            "UPDATE teams SET parent_id = (SELECT id FROM teams WHERE name = %s)"
            " WHERE name = %s",
            [
                (row.parent or None, row.name)
                for row in body.rows
                if status[row.name] != "same"
            ],
        )
        cur.execute(
            "UPDATE teams SET hr_synced_at = now() WHERE name = ANY(%s)",
            (list(status),),
        )
        return results
