"""신청한 직원이 정하는 결재경로. 보안 예외와 예산 신청이 함께 쓴다.

결재자들이 차례로 처리하고, 결재가 모두 끝나면 신청마다 정해 둔 담당자가 마지막으로 승인한다.
"""

from datetime import datetime
from typing import Annotated, Literal, Self, get_args

from fastapi import HTTPException
from psycopg import Connection
from psycopg.sql import SQL, Identifier
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from app.auth import CAN_LOG_IN

# 결재경로의 구분. 맨 앞의 기안은 신청한 직원이라 저장하지 않는다
PassKind = Literal["검토", "협조"]  # 확인하고 다음 사람에게 넘긴다
FinalKind = Literal["결재", "전결", "대결", "전대결"]  # 결재를 끝낸다
ABSENT = "공석"  # 자리에 없는 사람. 차례를 건너뛴다
Absence = Literal["연가", "출장", "교육"]
Kind = PassKind | FinalKind | Literal["공석"]
FINAL = get_args(FinalKind)

RowId = Annotated[int, Field(ge=1, lt=2**63)]
Title = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, min_length=1, max_length=100, pattern=r"^[^\x00]+$"
    ),
]


class PathStep(BaseModel):
    model_config = ConfigDict(extra="forbid")

    account_id: RowId
    kind: Kind
    absence: Absence | None = None  # 공석인 까닭

    @model_validator(mode="after")
    def check_absence(self) -> Self:
        if (self.kind == ABSENT) != (self.absence is not None):
            raise ValueError("공석이면 연가, 출장, 교육 중에서 고릅니다")
        return self


# 결재 순서대로
ApprovalPath = Annotated[list[PathStep], Field(min_length=1, max_length=20)]
# 전사 정책에서 전자결재를 쓰지 않는 신청은 결재경로 없이 보낸다
AskedPath = Annotated[list[PathStep], Field(max_length=20)]


class Step(BaseModel):
    """결재 한 단계. 신청한 사람과 처리하는 사람이 같은 내용을 본다."""

    name: str
    kind: Kind
    absence: Absence | None
    team: str | None  # 지금의 소속과 직위
    position: str | None
    # pending은 지금 차례, waiting은 앞사람을 기다리거나 앞에서 끝나 처리하지 않은 것
    # absent는 자리에 없어 건너뛰는 사람
    status: Literal["waiting", "pending", "approved", "rejected", "absent"]
    at: datetime | None


class MyPart(BaseModel):
    """받은 신청에서 내가 맡은 단계"""

    is_my_turn: bool
    is_final: bool  # 마지막 결재자. 승인하면 결재가 끝나고 담당자에게 넘어간다
    my_kind: Kind
    my_at: datetime | None  # 내가 처리한 때


def needs_path(
    conn: Connection, kind: Literal["budget", "exception"], path: list[PathStep]
) -> bool:
    """새 신청이 결재를 거치는지. 거치지 않으면 보낸 경로를 쓰지 않고 바로 담당자에게 넘긴다."""
    found = conn.execute(
        SQL("SELECT {} FROM company_policy").format(Identifier(f"approves_{kind}"))
    )
    needs = found.fetchone()[0]
    if needs and not path:
        raise HTTPException(422, "결재경로 지정 필요")
    return needs


def check_path(path: list[PathStep], account_id: int) -> None:
    people = [step.account_id for step in path]
    if any(step.account_id == account_id and step.kind not in FINAL for step in path):
        raise HTTPException(422, "본인은 최종 결재하는 사람으로만 넣을 수 있습니다")
    if len(set(people)) < len(people):
        raise HTTPException(422, "같은 사람을 두 번 넣을 수 없습니다")
    working = [step.kind for step in path if step.kind != ABSENT]
    if sum(kind in FINAL for kind in working) != 1:
        names = ", ".join(FINAL)
        raise HTTPException(422, f"최종 결재할 사람({names})을 한 명 넣어 주세요")
    if working[-1] not in FINAL:
        raise HTTPException(422, "최종 결재할 사람 뒤에는 검토나 협조를 둘 수 없습니다")


def is_solo(steps: list[dict], account_id: int) -> bool:
    """1인 결재. 신청한 직원이 혼자 결재까지 한다."""
    working = [step["account_id"] for step in steps if step["kind"] != ABSENT]
    return working == [account_id]


def my_part(steps: list[dict], account_id: int) -> dict:
    mine = next(s for s in steps if s["account_id"] == account_id)
    return {
        "is_my_turn": mine["status"] == "pending",
        "is_final": mine["kind"] in FINAL,
        "my_kind": mine["kind"],
        "my_at": mine["at"],
    }


def check_turn(row: dict | None, account_id: int) -> None:
    """row는 먼저 잠그고 읽은 신청이다. 내가 처리할 차례가 아니면 멈춘다."""
    if row is None or account_id not in {s["account_id"] for s in row["steps"]}:
        raise HTTPException(404, "받은 결재를 찾을 수 없습니다")
    if row["status"] != "pending":
        raise HTTPException(409, "이미 끝난 신청입니다")
    if not my_part(row["steps"], account_id)["is_my_turn"]:
        raise HTTPException(409, "지금은 처리할 차례가 아닙니다")


class StepTable:
    """신청 종류마다 따로 있는 결재 단계 표. 칸의 이름은 신청 번호(owner)만 다르다.

    row는 이 SQL을 끼워 넣을 쿼리에서 신청 표를 부르는 이름이다.
    """

    def __init__(self, table: str, owner: str, row: str):
        names = {
            "table": Identifier(table),
            "owner": Identifier(owner),
            "row": Identifier(row),
            "absent": ABSENT,
        }
        # 결재가 끝나 담당자를 기다린다. 결재경로 없이 낸 신청도 그렇다
        self.is_reviewing = SQL(
            """
            ({row}.status = 'pending' AND NOT EXISTS (
                SELECT 1 FROM {table}
                WHERE {owner} = {row}.id AND status IS NULL AND kind <> {absent}))
            """
        ).format(**names)
        self.as_json = SQL(
            """
            (SELECT COALESCE(json_agg(json_build_object(
                'account_id', s.account_id, 'name', s.name, 'kind', s.kind,
                'absence', s.absence, 'at', s.decided_at,
                'team', t.name, 'position', p.name,
                'status', CASE WHEN s.kind = {absent} THEN 'absent'
                    WHEN s.status IS NOT NULL THEN s.status
                    WHEN {row}.status = 'pending' AND s.position = (
                        SELECT min(position) FROM {table}
                        WHERE {owner} = {row}.id AND status IS NULL
                          AND kind <> {absent})
                    THEN 'pending' ELSE 'waiting' END) ORDER BY s.position), '[]')
             FROM {table} s
             LEFT JOIN login_accounts b ON b.id = s.account_id
             LEFT JOIN teams t ON t.id = b.team_id
             LEFT JOIN positions p ON p.id = b.position_id
             WHERE s.{owner} = {row}.id)
            """
        ).format(**names)
        # 내가(%(id)s) 처리할 것과 처리한 것. 앞사람을 기다리는 것은 차례가 와야 보인다
        self.received = SQL(
            """
            JOIN {table} mine ON mine.{owner} = {row}.id AND mine.account_id = %(id)s
            WHERE mine.status IS NOT NULL OR (
                {row}.status = 'pending' AND mine.kind <> {absent}
                AND NOT EXISTS (
                    SELECT 1 FROM {table}
                    WHERE {owner} = {row}.id AND status IS NULL
                      AND kind <> {absent} AND position < mine.position))
            ORDER BY mine.status IS NULL DESC, mine.decided_at DESC, {row}.id LIMIT 500
            """
        ).format(**names)
        self._insert = SQL(
            "INSERT INTO {table} ({owner}, position, account_id, name, kind, absence)"
            " VALUES (%s, %s, %s, %s, %s, %s)"
        ).format(**names)
        self._finish = SQL(
            "UPDATE {table} SET status = %s, decided_at = now()"
            " WHERE {owner} = %s AND account_id = %s"
        ).format(**names)

    def save(
        self, conn: Connection, number: int, path: list[PathStep], account_id: int
    ) -> None:
        """새로 낸 신청의 결재경로를 저장한다."""
        check_path(path, account_id)
        people = dict(
            conn.execute(
                SQL(
                    "SELECT id, name FROM login_accounts WHERE id = ANY(%s) AND {}"
                ).format(CAN_LOG_IN),
                ([step.account_id for step in path],),
            ).fetchall()
        )
        if len(people) < len(path):
            raise HTTPException(409, "결재할 수 없는 직원이 있습니다")
        with conn.cursor() as cur:
            cur.executemany(
                self._insert,
                [
                    (number, n, s.account_id, people[s.account_id], s.kind, s.absence)
                    for n, s in enumerate(path, 1)
                ],
            )
        # 1인 결재는 바로 담당자에게 넘긴다. 화면에서 한 번 더 물어보고 보낸다
        if is_solo([step.model_dump() for step in path], account_id):
            self.finish(conn, number, account_id, "approved")

    def finish(
        self, conn: Connection, number: int, account_id: int, status: str
    ) -> None:
        conn.execute(self._finish, (status, number, account_id))
