"""직원 명단을 한 번에 올린다. 사번으로 찾아, 없으면 등록하고 있으면 바뀐 값만 고친다.

전에 받았는데 이번 명단에서 빠진 직원은 알려 주고, 확인한 사람만 퇴사 처리하고 중지한다.
퇴사 처리하면 그 직원의 Prism 키도 폐기한다. 퇴사를 취소해도 폐기한 키는 살아나지 않는다.
지난 사용 기록이 남아야 해서 계정은 지우지 않는다. 한 줄이라도 틀리면 아무것도 바꾸지 않는다.
이름이 다르면 개명일 수도, 다른 사람이 사번을 물려받은 것일 수도 있어 확인한 사람만 바꾼다.
올린 직원의 이름, 이메일, 팀, 직위는 인사 시스템에서 받은 것으로 보고, 콘솔에서 바꾸지 못하게 한다.
비밀번호는 만들지 않는다. SSO가 없는 회사는 사용자관리에서 직원마다 만든다.
"""

from collections import Counter
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from psycopg.rows import dict_row
from pydantic import BaseModel, Field, StringConstraints, TypeAdapter, ValidationError

from app.accounts import Email, EmployeeNo, find_admins, keep_admin
from app.auth import require_admin
from app.db import connect
from app.teams import Name

router = APIRouter(
    prefix="/accounts/import", dependencies=[Depends(require_admin)], tags=["계정"]
)

MAX_ROWS = 2000
Cell = Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)]
CHECKS = [
    (
        "employee_no",
        TypeAdapter(EmployeeNo),
        "사번 형식 오류. 영문, 숫자, . _ - 만 가능",
    ),
    ("name", TypeAdapter(Name), "이름 확인 필요"),
    ("email", TypeAdapter(Email), "이메일 형식 확인 필요"),
]


class RosterRow(BaseModel):
    """명단의 한 줄. 이메일, 팀, 직위는 비어 있으면 지금 값을 그대로 둔다."""

    employee_no: Cell
    name: Cell
    email: Cell = ""
    team_code: Cell = ""  # 조직 코드. 있으면 팀 이름은 보지 않는다
    team: Cell = ""
    position: Cell = ""


class Roster(BaseModel):
    rows: Annotated[list[RosterRow], Field(min_length=1, max_length=MAX_ROWS)]
    # 명단에서 빠진 직원 가운데 퇴사한 것으로 확인한 계정의 번호
    gone: Annotated[list[int], Field(max_length=10000)] = []
    # 이름이 바뀐 직원 가운데 같은 사람인 것을 확인한 계정의 번호
    renamed: Annotated[list[int], Field(max_length=MAX_ROWS)] = []


class RowResult(BaseModel):
    employee_no: str
    name: str
    status: Literal["new", "changed", "same", "error", "missing"]
    message: str = ""
    id: int | None = None  # missing이거나 이름이 바뀔 때 계정 번호
    old_name: str | None = None  # 이름이 바뀔 때 등록된 이름
    keys: int = 0  # missing일 때, 퇴사 처리하면 폐기되는 Prism 키의 수
    needs_check: bool = False  # 따로 정한 한도를 가지고 팀을 옮긴다


def clean(row: RosterRow) -> tuple[dict, str]:
    """형식을 맞춘 값과, 틀렸으면 그 까닭"""
    values = row.model_dump()
    for name, adapter, message in CHECKS:
        if name == "email" and not values[name]:
            continue
        try:
            values[name] = adapter.validate_python(values[name])
        except ValidationError:
            return values, message
    return values, ""


def plan(cur, roster: Roster, me: int | None) -> tuple[list[RowResult], list[dict]]:
    """줄마다 어떻게 되는지와, 실제로 넣거나 고칠 값. 올리는 본인은 빠졌어도 묻지 않는다"""
    ids = {}
    for table in ("teams", "positions"):
        cur.execute(f"SELECT id, name FROM {table}")
        ids[table] = {row["name"]: row["id"] for row in cur}
    cur.execute("SELECT code, id FROM teams WHERE code IS NOT NULL")
    codes = {row["code"]: row["id"] for row in cur}
    names = {
        table: {number: name for name, number in found.items()}
        for table, found in ids.items()
    }
    cur.execute(
        "SELECT id, employee_no, name, email, team_id, position_id, hr_synced_at,"
        " left_at, monthly_limit_usd,"
        " EXISTS (SELECT 1 FROM console_roles WHERE account_id = a.id) AS has_role,"
        " (SELECT count(*) FROM api_keys WHERE account_id = a.id"
        " AND tool IS NULL AND revoked_at IS NULL) AS keys"
        " FROM login_accounts a"
    )
    accounts = {row["employee_no"]: row for row in cur}
    cleaned = [clean(row) for row in roster.rows]
    numbers = Counter(values["employee_no"] for values, _ in cleaned)
    # 명단대로 바꾼 뒤의 이메일이 겹치는지 본다. 명단 안에서 서로 바꾸는 것은 괜찮다
    emails = {number: row["email"] for number, row in accounts.items() if row["email"]}
    emails |= {v["employee_no"]: v["email"] for v, _ in cleaned if v["email"]}
    owners = Counter(emails.values())

    results, changes = [], []
    for values, error in cleaned:
        before = accounts.get(values["employee_no"])
        after = {
            "name": values["name"],
            "email": values["email"] or None,
            "team_id": codes.get(values["team_code"])
            if values["team_code"]
            else ids["teams"].get(values["team"]),
            "position_id": ids["positions"].get(values["position"]),
        }
        if not error and numbers[values["employee_no"]] > 1:
            error = "명단 내 사번 중복"
        elif not error and values["email"] and owners[values["email"]] > 1:
            error = "이메일 중복"
        elif not error and values["team_code"] and after["team_id"] is None:
            error = (
                f"등록되지 않은 조직 코드: {values['team_code']}. 조직도 먼저 올리기"
            )
        elif not error and values["team"] and after["team_id"] is None:
            error = f"등록되지 않은 팀: {values['team']}"
        elif not error and values["position"] and after["position_id"] is None:
            error = f"등록되지 않은 직위: {values['position']}"
        status, message, renamed = "error", error, {}
        if not error and before is None:
            status = "new"
            changes.append({"id": None, **values, **after})
        elif not error:
            diff = {k: v for k, v in after.items() if v is not None and v != before[k]}
            status = "changed" if diff else "same"
            message = describe(before, diff, names)
            extra = []
            if before["left_at"]:
                extra.append("퇴사 처리 취소, 다시 사용")
            if before["hr_synced_at"] is None:  # 처음 받으면 값이 같아도 잠긴다
                extra.append("이제 파일로만 변경")
            if extra:
                status = "changed"
                message = ", ".join(filter(None, [message, *extra]))
            if "name" in diff:
                renamed = {"id": before["id"], "old_name": before["name"]}
            if diff:
                changes.append({"id": before["id"], "diff": diff})
        results.append(
            RowResult(
                employee_no=values["employee_no"],
                name=values["name"],
                status=status,
                message=message,
                needs_check=status == "changed"
                and before["monthly_limit_usd"] is not None
                and after["team_id"] not in (None, before["team_id"]),
                **renamed,
            )
        )
    for number, account in accounts.items():
        is_received = account["hr_synced_at"] and not account["left_at"]
        if is_received and number not in numbers and account["id"] != me:
            place = (
                names["teams"].get(account["team_id"]),
                names["positions"].get(account["position_id"]),
                f"Prism 키 {account['keys']}개" if account["keys"] else None,
            )
            results.append(
                RowResult(
                    employee_no=number,
                    name=account["name"],
                    status="missing",
                    message=" · ".join(filter(None, place)),
                    id=account["id"],
                    keys=account["keys"],
                )
            )
    return results, changes


def describe(before: dict, diff: dict, names: dict) -> str:
    parts = []
    if "name" in diff:
        parts.append(f"이름 {before['name']} → {diff['name']}")
    if "email" in diff:
        parts.append(f"이메일 {before['email'] or '없음'} → {diff['email']}")
    for column, label, table in (
        ("team_id", "팀", "teams"),
        ("position_id", "직위", "positions"),
    ):
        if column in diff:
            old = names[table].get(before[column], "없음")
            parts.append(f"{label} {old} → {names[table][diff[column]]}")
    if "team_id" in diff and before["has_role"]:
        parts.append("콘솔 역할 해제")
    if "team_id" in diff and before["monthly_limit_usd"] is not None:
        limit = f"{before['monthly_limit_usd']:,.6f}".rstrip("0").rstrip(".")
        parts.append(f"따로 정한 한도 ${limit} 유지")
    return ", ".join(parts)


@router.post("/preview", summary="직원 명단 미리 보기")
def preview_roster(body: Roster, request: Request) -> list[RowResult]:
    """아무것도 바꾸지 않고, 올리면 어떻게 되는지 줄마다 알려 준다."""
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        return plan(cur, body, request.state.actor.account_id)[0]


@router.post("", summary="직원 명단 올리기")
def import_roster(body: Roster, request: Request) -> list[RowResult]:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        # 미리 본 뒤에 다른 사람이 바꿨을 수 있어, 잠그고 다시 확인한다
        cur.execute("LOCK TABLE login_accounts IN SHARE ROW EXCLUSIVE MODE")
        results, changes = plan(cur, body, request.state.actor.account_id)
        admins = find_admins(cur)
        if wrong := sum(result.status == "error" for result in results):
            raise HTTPException(409, f"오류 {wrong}건으로 등록 취소.")
        unsure = [r for r in results if r.old_name and r.id not in body.renamed]
        if unsure:
            names = ", ".join(r.old_name for r in unsure[:5])
            names += " 등" if len(unsure) > 5 else ""
            raise HTTPException(409, f"이름이 바뀐 직원 확인 필요: {names}")
        old = [change for change in changes if change["id"]]
        # 두 직원의 이메일을 서로 바꿔도 겹치지 않게 먼저 비운다
        cur.execute(
            "UPDATE login_accounts SET email = NULL WHERE id = ANY(%s)",
            ([change["id"] for change in old if "email" in change["diff"]],),
        )
        cur.executemany(
            """
            UPDATE login_accounts
            SET name = COALESCE(%(name)s, name),
                email = COALESCE(%(email)s, email),
                team_id = COALESCE(%(team_id)s, team_id),
                position_id = COALESCE(%(position_id)s, position_id)
            WHERE id = %(id)s
            """,
            [
                dict.fromkeys(("name", "email", "team_id", "position_id"))
                | change["diff"]
                | {"id": change["id"]}
                for change in old
            ],
        )
        cur.executemany(
            "INSERT INTO login_accounts (employee_no, name, email, team_id, position_id)"
            " VALUES (%(employee_no)s, %(name)s, %(email)s, %(team_id)s,"
            " %(position_id)s)",
            [change for change in changes if not change["id"]],
        )
        cur.execute(
            """
            UPDATE login_accounts
            SET hr_synced_at = now(), left_at = NULL,
                -- 퇴사 처리로 중지한 사람만 다시 켠다. 관리자가 따로 중지한 사람은 그대로다
                is_active = is_active OR left_at IS NOT NULL
            WHERE employee_no = ANY(%s)
            """,
            ([r.employee_no for r in results if r.status != "missing"],),
        )
        missing = {r.id: r for r in results if r.status == "missing"}
        gone = [id_ for id_ in missing if id_ in body.gone]
        cur.execute(
            "UPDATE login_accounts SET left_at = now(), is_active = false,"
            " suspended_through = NULL WHERE id = ANY(%s)",
            (gone,),
        )
        cur.execute("DELETE FROM login_sessions WHERE account_id = ANY(%s)", (gone,))
        cur.execute("DELETE FROM tool_logins WHERE account_id = ANY(%s)", (gone,))
        # 개발 도구의 키는 위에서 로그인을 지워 이미 쓸 수 없다
        cur.execute(
            "UPDATE api_keys SET revoked_at = now() WHERE account_id = ANY(%s)"
            " AND tool IS NULL AND revoked_at IS NULL RETURNING account_id",
            (gone,),
        )
        revoked = Counter(row["account_id"] for row in cur)
        keep_admin(cur, admins)
        for id_, result in missing.items():
            result.keys = revoked[id_]
            result.message = "퇴사 처리, 계정 중지" if id_ in gone else "그대로 둠"
            if revoked[id_]:
                result.message += f", Prism 키 {revoked[id_]}개 폐기"
        return results
