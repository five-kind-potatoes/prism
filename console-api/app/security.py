"""보안총괄. 관리자가 판단할 일을 기록에서 찾아 보여주고, 판단을 남긴다."""

from datetime import date, datetime
from typing import Annotated, Literal, Self

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request
from psycopg import Connection
from psycopg.rows import dict_row
from psycopg.sql import SQL
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field, model_validator

from app.accounts import KOREA, AccountChange, change_account
from app.auth import CAN_LOG_IN, require_admin
from app.db import connect
from app.guard_logs import GUARD_LOGS
from app.guardrails import BUILT_IN_NAMES, text
from app.login import MAX_FAILURES
from app.security_keys import KeyStatus, read_keys

router = APIRouter(
    prefix="/security", dependencies=[Depends(require_admin)], tags=["보안총괄"]
)

DAYS = 30  # 이보다 오래된 일은 처리할 일로 올리지 않는다
MIN_BLOCKS = 3  # 한 사람이 하루에 이만큼 막히면 처리할 일이 된다
MANY_BLOCKS = 5  # 이만큼이면 심각
MANY_LOCKS = 2  # 하루에 로그인이 이만큼 잠기면 심각
MAX_HITS = 50  # 팝업에 보여줄 요청 수

# 처음부터 켜져 있는 검사. 어느 가드레일에도 없거나 기록만 하면 꺼진 것으로 본다
# 이름, 주소, 기밀 질문은 inference-api의 보안 모델이 켜져 있어야 해 관리자가 담아야 켜진다
DEFAULT_CHECKS = tuple(
    c for c in BUILT_IN_NAMES if c not in ("name", "address", "confidential")
)
SERIOUS_CHECKS = {"rrn", "passport", "license", "card", "password", "key"}

Result = Literal[
    "확인 완료",
    "개인정보 맞음",  # 이것과 아래는 전에 남긴 기록에만 있다
    "개인정보 아님",
    "계정 중지",
    "꺼진 상태 유지",
    "다시 열기",
]
# 처리할 일의 종류마다 고를 수 있는 판단
CHOICES: dict[str, set[str]] = {
    "info": {"확인 완료", "계정 중지"},
    "login": {"확인 완료", "계정 중지"},
    "guard": {"꺼진 상태 유지"},
}


class Hit(BaseModel):
    """막은 질문이나 MCP 호출 하나. 원문은 저장하지 않으므로 없다."""

    at: datetime
    task_name: str | None  # MCP면 부른 도구
    service: str
    kinds: dict[str, int]


class Task(BaseModel):
    id: str
    type: Literal["info", "login", "guard"]
    level: Literal["심각", "주의"]
    title: str
    place: str  # 팀 이름. 가드레일이면 "가드레일"
    at: datetime | None  # 마지막으로 생긴 시각
    count: int = 0  # 막은 요청이나 로그인 실패의 수
    month_count: int = 0  # 이 사람이 최근 30일 동안 막힌 요청
    past_reviews: int = 0  # 이 사람을 전에 검토한 횟수
    person: str | None = None  # 사번
    account_id: int | None = None  # 사번으로 찾은 계정
    is_active: bool = False  # 지금 로그인할 수 있는 계정인지
    hits: list[Hit] = []


class GuardrailState(BaseModel):
    name: str
    checks: int  # 막거나 가리는 항목
    log_only: int  # 기록만 하는 항목
    teams: int  # 정책에 따라 이 가드레일을 쓰는 팀
    all_teams: int


class Week(BaseModel):
    """최근 7일(한국 시각, 오늘 포함)의 요청. 세는 방법은 stats.py와 같다."""

    blocked: int  # 개인정보 때문에 막은 질문
    masked: int  # 개인정보를 가리고 보낸 질문
    mcp_blocked: int  # 같은 까닭으로 막은 MCP 호출
    mcp_masked: int


class Overview(BaseModel):
    tasks: list[Task]
    guardrails: list[GuardrailState]
    off_checks: list[str]  # 꺼진 기본 검사
    week: Week
    keys: KeyStatus


class NewReview(BaseModel):
    task_id: Annotated[str, Field(max_length=500)]
    seen_until: datetime | None = None  # 화면에 보인 Task.at을 그대로 보낸다
    result: Literal["확인 완료", "계정 중지", "꺼진 상태 유지"]
    # 아래 두 칸은 계정 중지에만 쓴다. 마지막 날을 비우면 풀 때까지다
    reason: text(100, 1) | None = None
    suspended_through: date | None = None

    @model_validator(mode="after")
    def check_suspension(self) -> Self:
        if self.result != "계정 중지":
            if self.reason or self.suspended_through:
                raise ValueError("사유와 종료일은 계정 중지에만 입력 가능.")
        elif self.reason is None:
            raise ValueError("중지 사유 입력 필요.")
        elif (
            self.suspended_through
            and self.suspended_through < datetime.now(KOREA).date()
        ):
            raise ValueError("종료일은 오늘 이후로 입력 필요.")
        return self


class Review(BaseModel):
    id: int
    result: Result
    task: Task  # 판단할 때 화면에 보인 내용
    reason: str | None
    suspended_through: date | None
    employee_no: str | None  # 비어 있으면 관리자 토큰을 쓴 프로그램이다
    name: str
    team: str | None  # 처리한 사람이 지금 속한 부서
    created_at: datetime
    # 판단만 남긴 것은 다시 열 수 있다. 계정 중지는 사용자관리에서 푼다
    can_reopen: bool


# 일마다 마지막 판단이 어디까지 보고 한 것인지. 다시 열었으면 비어 있다
SEEN = """
    seen AS (
        SELECT DISTINCT ON (task_id) task_id,
               CASE WHEN result <> '다시 열기' THEN seen_until END AS seen_until
        FROM security_reviews ORDER BY task_id, id DESC
    )
"""
# 마지막 판단 뒤에 생긴 것만 남긴다. task_id와 until은 화면에 보였던 일을 다시 찾을 때 쓴다
OPEN = """
    (seen_until IS NULL OR created_at > seen_until)
    AND (%(task_id)s::text IS NULL OR task_id = %(task_id)s)
    AND (%(until)s::timestamptz IS NULL OR created_at <= %(until)s)
"""


def info_tasks(cur, where: dict) -> list[Task]:
    """한 사람이 하루(한국 시각)에 여러 번 막힌 것. 직원을 모르면 서비스별로 센다."""
    cur.execute(
        f"""
        WITH {SEEN}, blocked AS (
            SELECT r.created_at, r.personal_info,
                   COALESCE('MCP ' || r.tool, r.task_name) AS task_name,
                   k.name AS service,
                   t.name AS team, lower(NULLIF(r.user_id, '')) AS person,
                   'info:' || COALESCE(lower(NULLIF(r.user_id, '')),
                                       'service/' || r.api_key_id)
                   || ':' || (r.created_at AT TIME ZONE 'Asia/Seoul')::date AS task_id
            FROM {GUARD_LOGS} r
            JOIN teams t ON t.id = r.team_id
            JOIN api_keys k ON k.id = r.api_key_id
            WHERE r.is_blocked
              AND r.created_at > now() - make_interval(days => %(days)s)
        ), month AS (
            SELECT person, count(*) AS month_count FROM blocked GROUP BY person
        )
        SELECT task_id AS id, person, month_count, count(*) AS count,
               max(created_at) AS at,
               (array_agg(team ORDER BY created_at DESC))[1] AS place,
               (array_agg(service ORDER BY created_at DESC))[1] AS service,
               (array_agg(json_build_object(
                   'at', created_at, 'task_name', task_name, 'service', service,
                   'kinds', COALESCE(personal_info, '{{}}'))
                   ORDER BY created_at DESC))[1:%(max_hits)s] AS hits
        FROM blocked LEFT JOIN seen USING (task_id) LEFT JOIN month USING (person)
        WHERE {OPEN}
        GROUP BY task_id, person, month_count HAVING count(*) >= %(min_blocks)s
        """,
        where | {"days": DAYS, "min_blocks": MIN_BLOCKS, "max_hits": MAX_HITS},
    )
    tasks = []
    for row in cur.fetchall():
        kinds = [kind for hit in row["hits"] for kind in hit["kinds"]]
        kind = max(kinds, key=kinds.count, default="개인정보")
        who = row["person"] or row["service"]
        tasks.append(
            Task(
                **row | {"month_count": row["month_count"] or row["count"]},
                type="info",
                level="심각" if row["count"] >= MANY_BLOCKS else "주의",
                title=f"{who} {kind} {row['count']}회 차단",
            )
        )
    return tasks


def login_tasks(cur, where: dict) -> list[Task]:
    """비밀번호를 여러 번 틀려 로그인이 잠긴 것. 하루에 한 사람당 하나다."""
    cur.execute(
        f"""
        WITH {SEEN}, locks AS (
            SELECT l.created_at, a.employee_no, a.role, t.name AS team,
                   'login:' || a.id || ':'
                   || (l.created_at AT TIME ZONE 'Asia/Seoul')::date AS task_id
            FROM login_locks l
            JOIN login_accounts a ON a.id = l.account_id
            LEFT JOIN teams t ON t.id = a.team_id
            WHERE l.created_at > now() - make_interval(days => %(days)s)
        )
        SELECT task_id AS id, employee_no AS person, role, team, count(*) AS locks,
               max(created_at) AS at
        FROM locks LEFT JOIN seen USING (task_id)
        WHERE {OPEN}
        GROUP BY task_id, employee_no, role, team
        """,
        where | {"days": DAYS},
    )
    tasks = []
    for row in cur.fetchall():
        is_serious = row["locks"] >= MANY_LOCKS or row["role"] == "admin"
        count = row["locks"] * MAX_FAILURES
        tasks.append(
            Task(
                id=row["id"],
                type="login",
                level="심각" if is_serious else "주의",
                title=f"{row['person']} 로그인 {count}회 실패",
                place=row["team"] or "소속 팀 없음",
                at=row["at"],
                count=count,
                person=row["person"],
            )
        )
    return tasks


def off_checks(cur) -> dict[str, str]:
    """꺼진 기본 검사와 그 상태"""
    cur.execute(
        "SELECT built_in, bool_and(action = 'log') AS is_log_only"
        " FROM guardrail_items JOIN guardrail_members ON item_id = id"
        " WHERE built_in IS NOT NULL GROUP BY built_in"
    )
    is_log_only = {row["built_in"]: row["is_log_only"] for row in cur.fetchall()}
    return {
        check: "기록만 함" if check in is_log_only else "꺼짐"
        for check in DEFAULT_CHECKS
        if is_log_only.get(check, True)
    }


def guard_tasks(cur, where: dict) -> list[Task]:
    """꺼진 기본 검사. 꺼 두기로 한 뒤에 가드레일이 또 바뀌면 다시 처리할 일이 된다."""
    tasks = []
    for check, state in off_checks(cur).items():
        name = BUILT_IN_NAMES[check]
        task_id = f"guard:{check}"
        cur.execute(
            """
            SELECT max(created_at) AS at FROM guardrail_changes
            WHERE string_to_array(summary, ', ') && %s
            """,
            ([f"{name} 추가", f"{name} 변경", f"{name} 빼기", "삭제"],),
        )
        at = cur.fetchone()["at"]
        cur.execute(
            "SELECT result, seen_until FROM security_reviews"
            " WHERE task_id = %s ORDER BY id DESC LIMIT 1",
            (task_id,),
        )
        last = cur.fetchone()
        is_kept = last and last["result"] != "다시 열기" and last["seen_until"] == at
        is_asked = where["task_id"] in (None, task_id) and where["until"] in (None, at)
        if is_kept or not is_asked:
            continue
        tasks.append(
            Task(
                id=task_id,
                type="guard",
                level="심각" if check in SERIOUS_CHECKS else "주의",
                title=f"{name} 검사 {state}",
                place="가드레일",
                at=at,
            )
        )
    return tasks


def add_people(cur, tasks: list[Task]) -> None:
    """사번으로 이름과 계정을 찾는다. 명단에 없는 사번이면 사번을 그대로 보여준다."""
    people = [task.person for task in tasks if task.person]
    if not people:
        return
    cur.execute(
        SQL(
            """
            SELECT employee_no, id, name, {} AS is_active,
                   (SELECT name FROM teams WHERE id = a.team_id) AS team,
                   (SELECT count(*) FROM security_reviews
                    WHERE person = a.employee_no AND result <> '다시 열기') AS reviews
            FROM login_accounts a WHERE a.employee_no = ANY(%s)
            """
        ).format(CAN_LOG_IN),
        (people,),
    )
    accounts = {row["employee_no"]: row for row in cur.fetchall()}
    for task in tasks:
        if account := accounts.get(task.person):
            task.title = task.title.replace(task.person, account["name"], 1)
            # 여러 팀이 함께 쓰는 서비스일 수 있어 키의 팀보다 직원의 팀을 보여준다
            task.place = account["team"] or task.place
            task.account_id = account["id"]
            task.is_active = account["is_active"]
            task.past_reviews = account["reviews"]


def find_tasks(
    conn: Connection, task_id: str | None = None, until: datetime | None = None
) -> list[Task]:
    """처리할 일. 심각한 것부터, 같으면 최근 것부터다.

    따로 저장하지 않고 기록에서 찾는다. 그래서 판단을 남기면 저절로 빠진다.
    """
    where = {"task_id": task_id, "until": until}
    with conn.cursor(row_factory=dict_row) as cur:
        tasks = info_tasks(cur, where) + login_tasks(cur, where)
        tasks += guard_tasks(cur, where)
        add_people(cur, tasks)
    tasks.sort(key=lambda task: task.at.timestamp() if task.at else 0, reverse=True)
    return sorted(tasks, key=lambda task: task.level != "심각")


def lock_task(conn: Connection, task_id: str) -> None:
    """두 관리자가 같은 일을 동시에 처리하면 한 명씩 하게 한다."""
    conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (task_id,))


def write_review(
    conn: Connection,
    request: Request,
    result: Result,
    task: Task,
    reason: str | None = None,
    suspended_through: date | None = None,
) -> int:
    actor = request.state.actor
    return conn.execute(
        """
        INSERT INTO security_reviews
            (task_id, result, task, seen_until, person, reason, suspended_through,
             employee_no, name)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id
        """,
        (
            task.id,
            result,
            Jsonb(task.model_dump(mode="json")),
            task.at,
            task.person,
            reason,
            suspended_through,
            actor.employee_no,
            actor.name,
        ),
    ).fetchone()[0]


def read_reviews(
    conn: Connection,
    limit: int = 1,
    review_id: int | None = None,
    before: int | None = None,
) -> list[Review]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT *,
                (SELECT t.name FROM login_accounts a JOIN teams t ON t.id = a.team_id
                 WHERE a.employee_no = r.employee_no) AS team,
                result NOT IN ('계정 중지', '다시 열기')
                AND NOT EXISTS (SELECT 1 FROM security_reviews later
                                WHERE later.task_id = r.task_id AND later.id > r.id)
                AND (task_id LIKE 'guard:%%'
                     OR seen_until > now() - make_interval(days => %(days)s))
                AS can_reopen
            FROM security_reviews r
            WHERE (%(id)s::bigint IS NULL OR id = %(id)s)
                AND (%(before)s::bigint IS NULL OR id < %(before)s)
            ORDER BY id DESC LIMIT %(limit)s
            """,
            {"id": review_id, "before": before, "limit": limit, "days": DAYS},
        )
        rows = cur.fetchall()
        off = {f"guard:{check}" for check in off_checks(cur)}
    for row in rows:
        # 그사이 다시 켠 검사는 열 일이 없다
        if row["task_id"].startswith("guard:") and row["task_id"] not in off:
            row["can_reopen"] = False
    return [Review(**row) for row in rows]


@router.get("", summary="보안총괄")
def read_overview() -> Overview:
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT g.name, count(i.id) FILTER (WHERE action <> 'log') AS checks,
                   count(i.id) FILTER (WHERE action = 'log') AS log_only,
                   (SELECT count(*) FROM teams WHERE closed_at IS NULL) AS all_teams,
                   (SELECT count(*) FROM teams t, LATERAL (
                        SELECT p.id, p.guard_mode, p.is_base
                        FROM policy_line(t.id) l JOIN policies p ON p.id = l.id
                        WHERE p.guard_mode <> 'follow' ORDER BY l.place LIMIT 1
                    ) p WHERE t.closed_at IS NULL AND (
                        -- 회사 기준이라 모든 팀이 검사하는 항목이 있거나
                        EXISTS (
                            SELECT 1 FROM guardrail_members m
                            LEFT JOIN company_policy_items c USING (item_id)
                            WHERE m.guardrail_id = g.id AND c.mode IS NULL)
                        -- 팀에서 고르는 항목이 있고 팀의 정책이 더한 가드레일
                        OR EXISTS (
                            SELECT 1 FROM guardrail_members m
                            JOIN company_policy_items c USING (item_id)
                            WHERE m.guardrail_id = g.id AND c.mode = 'team')
                        AND (p.guard_mode = 'all' AND NOT p.is_base OR EXISTS (
                            SELECT 1 FROM policy_guardrails
                            WHERE policy_id = p.id AND guardrail_id = g.id))
                    )) AS teams
            FROM guardrails g
            -- AI 판단 항목은 저장만 하고 아직 검사하지 않으므로 세지 않는다
            LEFT JOIN (guardrail_members m JOIN guardrail_items i
                ON i.id = m.item_id AND i.method <> 'ai') ON m.guardrail_id = g.id
            GROUP BY g.id ORDER BY g.id
            """
        )
        guardrails = [GuardrailState(**row) for row in cur.fetchall()]
        # 보안총괄에는 합계만 보인다. 자세한 것은 security_stats.py에 있다
        cur.execute(
            f"""
            SELECT count(*) FILTER (WHERE is_blocked AND source = 'question')
                       AS blocked,
                   count(*) FILTER (WHERE is_masked AND source = 'question')
                       AS masked,
                   count(*) FILTER (WHERE is_blocked AND source = 'mcp')
                       AS mcp_blocked,
                   count(*) FILTER (WHERE is_masked AND source = 'mcp')
                       AS mcp_masked
            FROM {GUARD_LOGS} logs
            WHERE created_at >= ((now() AT TIME ZONE 'Asia/Seoul')::date - 6)::timestamp
                AT TIME ZONE 'Asia/Seoul'
            """
        )
        return Overview(
            week=Week(**cur.fetchone()),
            guardrails=guardrails,
            off_checks=[
                f"{BUILT_IN_NAMES[check]} {state}"
                for check, state in off_checks(cur).items()
            ],
            tasks=find_tasks(conn),
            keys=read_keys(cur),
        )


@router.get("/reviews", summary="보안 처리 기록")
def list_reviews(
    limit: Annotated[int, Query(ge=1, le=1000)] = 100,
    before: Annotated[int | None, Query(ge=1, lt=2**63)] = None,
) -> list[Review]:
    """누가 어떻게 판단했는지 최근 것부터 본다. 고치거나 지우는 기능은 없다.

    더 오래된 것은 받은 마지막 id를 before에 넣어 이어서 받는다.
    """
    with connect() as conn:
        return read_reviews(conn, limit, before=before)


@router.post("/reviews", status_code=201, summary="보안 처리")
def create_review(body: NewReview, request: Request) -> Review:
    """화면에 보인 데까지 판단한 것으로 남긴다. 그 뒤에 또 생긴 일은 남는다."""
    with connect() as conn:
        lock_task(conn, body.task_id)
        tasks = find_tasks(conn, body.task_id, body.seen_until)
        if not tasks:
            raise HTTPException(409, "이미 처리됐거나 바뀐 일. 새로고침 후 확인 필요.")
        task = tasks[0]
        if body.result not in CHOICES[task.type]:
            raise HTTPException(422, "이 일에는 할 수 없는 처리.")
        review_id = write_review(
            conn, request, body.result, task, body.reason, body.suspended_through
        )
        if body.result == "계정 중지":
            if not task.is_active:
                raise HTTPException(409, "중지할 계정 없음.")
            is_admin = conn.execute(
                "SELECT role = 'admin' FROM login_accounts WHERE id = %s",
                (task.account_id,),
            ).fetchone()[0]
            if is_admin and request.state.actor.role != "admin":
                raise HTTPException(
                    403, "전체 관리자의 계정은 전체 관리자만 중지 가능."
                )
            # 실패하면 오류가 나서 위의 기록도 남지 않는다
            change_account(
                task.account_id,
                AccountChange(
                    is_active=False, suspended_through=body.suspended_through
                ),
                request,
            )
        return read_reviews(conn, review_id=review_id)[0]


@router.post("/reviews/{review_id}/reopen", status_code=201, summary="보안 다시 열기")
def reopen_review(
    review_id: Annotated[int, Path(ge=1, lt=2**63)], request: Request
) -> Review:
    with connect() as conn:
        row = conn.execute(
            "SELECT task_id FROM security_reviews WHERE id = %s", (review_id,)
        ).fetchone()
        if row is None:
            raise HTTPException(404, "기록 없음.")
        lock_task(conn, row[0])
        review = read_reviews(conn, review_id=review_id)[0]
        if not review.can_reopen:
            raise HTTPException(409, "다시 열 수 없는 처리.")
        new_id = write_review(conn, request, "다시 열기", review.task)
        return read_reviews(conn, review_id=new_id)[0]
