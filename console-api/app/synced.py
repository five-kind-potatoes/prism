"""재무·인사 시스템에서 받은 예산과 위 조직.

전사 정책에서 허용하면 정한 범위 안에서 관리자가 고칠 수 있다. 고정이면 받은 적이 없는 조직도
파일로만 바꾼다. 고친 값은 파일을 다시 올려도 그대로 두고,
받은 값은 따로 저장해 무엇이 다른지 보여주고 되돌린다.
"""

from datetime import datetime
from decimal import Decimal
from typing import Literal

from fastapi import HTTPException
from psycopg import Connection
from psycopg.rows import dict_row
from psycopg.sql import SQL
from pydantic import BaseModel

from app.auth import Actor
from app.guardrails import text

Kind = Literal["budget", "org"]
# 받은 값을 고칠 때만 꼭 적는다
EditReason = text(100) | None
# 받은 값과 다른지
DIFFERS = {
    "budget": SQL(
        "(t.budget_synced_at IS NOT NULL AND (t.monthly_budget_usd, t.org_budget_usd)"
        " IS DISTINCT FROM (t.synced_monthly_usd, t.synced_org_usd))"
    ),
    "org": SQL(
        "(t.hr_synced_at IS NOT NULL"
        " AND t.parent_id IS DISTINCT FROM t.synced_parent_id)"
    ),
}
RESTORE = {
    "budget": SQL(
        "monthly_budget_usd = t.synced_monthly_usd, org_budget_usd = t.synced_org_usd"
    ),
    "org": SQL("parent_id = t.synced_parent_id"),
}


class Edit(BaseModel):
    """예산이나 위 조직이 받은 값과 다른 조직. 월 예산이 달라져 전체 예산도 달라졌으면 전체 예산만 적는다"""

    team_id: int
    team: str
    kind: Kind
    item: Literal["월 예산", "조직 전체 예산", "위 조직"]
    synced: Decimal | str | None  # 받은 값. 예산을 안 정했거나 맨 위 조직이면 비어 있다
    now: Decimal | str | None
    name: str  # 고친 사람
    reason: str
    created_at: datetime


def lock_teams(conn: Connection) -> None:
    conn.execute("LOCK TABLE teams IN SHARE ROW EXCLUSIVE MODE")


def read_edits(conn: Connection) -> list[Edit]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT t.id AS team_id, t.name AS team, e.kind, v.item, v.synced, v.now,
                   e.name, e.reason, e.created_at, v.is_money
            FROM synced_edits e JOIN teams t ON t.id = e.team_id
            CROSS JOIN LATERAL (VALUES
                ('budget', '월 예산', t.synced_monthly_usd::text,
                 t.monthly_budget_usd::text, true),
                ('budget', '조직 전체 예산', t.synced_org_usd::text,
                 t.org_budget_usd::text, true),
                ('org', '위 조직', (SELECT name FROM teams WHERE id = t.synced_parent_id),
                 (SELECT name FROM teams WHERE id = t.parent_id), false)
            ) v(kind, item, synced, now, is_money)
            WHERE v.kind = e.kind AND v.synced IS DISTINCT FROM v.now
              AND NOT (v.item = '월 예산'
                       AND t.synced_org_usd IS DISTINCT FROM t.org_budget_usd)
            ORDER BY e.created_at DESC, t.id
            """
        )
        found = []
        for row in cur:
            if row.pop("is_money"):
                for side in ("synced", "now"):
                    row[side] = None if row[side] is None else Decimal(row[side])
            found.append(Edit(**row))
        return found


def check_edit(cur, team_id: int, kind: Kind, reason: str | None) -> bool:
    """고쳐도 되는지 보고, 받은 값이면 True를 돌려준다. 올리는 도중이면 기다린다."""
    cur.execute(
        "SELECT can_edit_budget, can_edit_org, budget_move = 100 AS is_total_free"
        " FROM company_policy FOR SHARE"
    )
    # 조직의 이동 범위는 위 조직을 바꾸는 곳에서 본다
    rules = cur.fetchone()
    cur.execute(
        "SELECT budget_synced_at AS budget, hr_synced_at AS org FROM teams"
        " WHERE id = %s FOR UPDATE",
        (team_id,),
    )
    row = cur.fetchone()
    if row is None:
        return False
    # 받은 적이 없는 조직도 전사 정책을 따른다
    name = "예산" if kind == "budget" else "조직"
    if not rules[f"can_edit_{kind}"]:
        raise HTTPException(
            409,
            f"전사 정책에서 {name}을 연동 값으로 고정함."
            f" 전사 정책의 {name} 수정에서 변경 가능",
        )
    if kind == "budget" and not rules["is_total_free"]:
        raise HTTPException(
            409,
            "전사 정책에서 예산 이동만 허용함."
            " 금액 수정은 전사 정책의 예산 수정에서 '전체 수정'일 때 가능",
        )
    if row[kind] is None:
        return False
    if not reason:
        raise HTTPException(422, "연동 값을 고치는 사유 입력 필요")
    return True


def note_edit(cur, team_id: int, kind: Kind, actor: Actor, reason: str) -> None:
    """받은 값과 달라졌으면 누가 왜 고쳤는지 남긴다."""
    cur.execute(
        """
        INSERT INTO synced_edits (team_id, kind, employee_no, name, reason)
        VALUES (%s, %s, %s, %s, %s)
        ON CONFLICT (team_id, kind) DO UPDATE
        SET employee_no = EXCLUDED.employee_no, name = EXCLUDED.name,
            reason = EXCLUDED.reason, created_at = now()
        """,
        (team_id, kind, actor.employee_no, actor.name, reason),
    )
    drop_same(cur, kind)


def drop_same(cur, kind: Kind) -> None:
    """받은 값과 같아진 것은 고친 것으로 보지 않는다."""
    cur.execute(
        SQL(
            "DELETE FROM synced_edits e USING teams t"
            " WHERE t.id = e.team_id AND e.kind = %s AND NOT {}"
        ).format(DIFFERS[kind]),
        (kind,),
    )


def edited_teams(cur, kind: Kind) -> set[int]:
    cur.execute("SELECT team_id FROM synced_edits WHERE kind = %s", (kind,))
    return {row["team_id"] for row in cur}


def restore(conn: Connection, team_id: int, kind: Kind) -> str:
    """한 조직을 받은 값으로 되돌리고 이름을 돌려준다."""
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL("UPDATE teams t SET {} WHERE t.id = %s AND {} RETURNING name").format(
                RESTORE[kind], DIFFERS[kind]
            ),
            (team_id,),
        )
        row = cur.fetchone()
        if row is None:
            raise HTTPException(409, "이미 연동 값과 같음")
        drop_same(cur, kind)
        refuse_loop(cur)
        return row["name"]


def restore_all(conn: Connection, kind: Kind) -> None:
    lock_teams(conn)
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            SQL("UPDATE teams t SET {} WHERE {}").format(RESTORE[kind], DIFFERS[kind])
        )
        drop_same(cur, kind)
        refuse_loop(cur)


def find_loop(parents: dict) -> set:
    """위로 따라가면 자신에게 돌아오는 조직"""
    found = set()
    for start in parents:
        seen = set()
        above = parents.get(start)
        while above is not None and above != start and above not in seen:
            seen.add(above)
            above = parents.get(above)
        if above == start:
            found.add(start)
    return found


def refuse_loop(cur) -> None:
    cur.execute("SELECT id, name, parent_id FROM teams")
    rows = cur.fetchall()
    if loop := find_loop({row["id"]: row["parent_id"] for row in rows}):
        names = ", ".join(sorted(row["name"] for row in rows if row["id"] in loop))
        raise HTTPException(409, f"되돌리면 서로의 아래가 되는 조직: {names}")
