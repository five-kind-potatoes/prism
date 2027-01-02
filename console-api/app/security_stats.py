"""보안통계. 가드레일에 걸린 질문과 MCP 호출을 날짜, 종류, 팀별로 센다."""

from datetime import date, datetime, timedelta
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from psycopg.rows import dict_row
from pydantic import BaseModel

from app import gateway
from app.auth import require_admin
from app.db import connect
from app.exports import MAX_ROWS
from app.guard_logs import GUARD_LOGS, Source
from app.guardrails import LOG_NAMES, NEED_PII
from app.stats import count_days

router = APIRouter(
    prefix="/stats", dependencies=[Depends(require_admin)], tags=["통계"]
)


class GuardSum(BaseModel):
    """걸린 질문과 MCP 호출의 수. 세는 방법은 stats.py와 같다."""

    requests: int = 0  # 걸리지 않은 것까지 모두
    blocked: int = 0
    masked: int = 0


class Judged(BaseModel):
    """보안총괄에서 개인정보가 맞는지 판단한 일."""

    judged: int = 0
    wrong: int = 0  # "개인정보 아님"으로 판단한 것


class PeriodSum(GuardSum, Judged):
    pass


class GuardDay(GuardSum):
    day: date


class Kind(Judged):
    """질문 하나에 여러 종류가 있으면 종류마다 센다."""

    name: str
    blocked: int = 0  # 이 종류가 들어 있던 막은 질문
    masked: int = 0
    logged: int = 0  # 그대로 보내고 기록만 한 질문
    previous: int = 0  # 앞 기간에 막거나 가린 질문
    is_checked: bool = False  # 지금 검사하는지. 아니면 0건이 안전하다는 뜻이 아니다


class GuardTeam(GuardSum):
    name: str
    top_kind: str | None  # 가장 많이 걸린 종류


class SecurityStats(BaseModel):
    current: PeriodSum
    previous: PeriodSum  # 바로 앞의 같은 날짜 수
    days: list[GuardDay]  # 질문이 없는 날도 0으로 넣는다
    kinds: list[Kind]  # 등록한 검사 대상은 걸리지 않았어도 넣는다
    teams: list[GuardTeam]


class GuardHit(BaseModel):
    """걸린 질문이나 MCP 호출 하나. 원문은 저장하지 않으므로 없다."""

    id: UUID
    source: Source
    at: datetime
    user_id: str | None
    employee: str | None  # 직원 명단에 없으면 비어 있다
    team: str
    service: str
    tool: str | None  # MCP에서 부른 도구. 질문이면 비어 있다
    is_blocked: bool
    personal_info: dict[str, int] | None  # 막거나 가린 값의 종류와 개수
    logged_info: dict[str, int] | None  # 기록만 한 값의 종류와 개수


class GuardHits(BaseModel):
    total: int
    hits: list[GuardHit]  # 최근 것부터 MAX_HITS건까지


MAX_HITS = 2000

# 팀은 직원의 소속 팀이다. 여러 팀이 함께 쓰는 서비스가 있어 돈을 낸 팀으로는 알 수 없다.
# 직원을 모르면 돈을 낸 팀으로 센다
LOGS = f"""
    WITH logs AS MATERIALIZED (
        SELECT r.*, a.name AS employee, t.name AS team,
               day, day >= %(start)s::date AS is_current
        FROM {GUARD_LOGS} r
        LEFT JOIN login_accounts a ON a.employee_no = lower(NULLIF(r.user_id, ''))
        JOIN teams t ON t.id = COALESCE(a.team_id, r.team_id)
        CROSS JOIN LATERAL (
            SELECT (r.created_at AT TIME ZONE 'Asia/Seoul')::date AS day) d
        WHERE r.created_at >= %(before)s::date::timestamp AT TIME ZONE 'Asia/Seoul'
          AND r.created_at < %(until)s::date::timestamp AT TIME ZONE 'Asia/Seoul'
          AND (%(source)s::text IS NULL OR r.source = %(source)s)
    )
"""
SUMS = """
    count(*) AS requests, count(*) FILTER (WHERE is_blocked) AS blocked,
    count(*) FILTER (WHERE is_masked) AS masked
"""

# 일마다 마지막 판단만 본다. 다시 열었으면 아직 판단하지 않은 것이다.
# 계정 중지는 개인정보가 맞는지 고른 것이 아니라서 뺀다
JUDGED = """
    WITH last AS (
        SELECT DISTINCT ON (task_id) result, task,
               (seen_until AT TIME ZONE 'Asia/Seoul')::date >= %(start)s::date
                   AS is_current
        FROM security_reviews
        WHERE task_id LIKE 'info:%%'
          AND seen_until >= %(before)s::date::timestamp AT TIME ZONE 'Asia/Seoul'
          AND seen_until < %(until)s::date::timestamp AT TIME ZONE 'Asia/Seoul'
        ORDER BY task_id, id DESC
    )
    SELECT is_current, result = '개인정보 아님' AS is_wrong,
           ARRAY(SELECT DISTINCT jsonb_object_keys(hit -> 'kinds')
                 FROM jsonb_array_elements(task -> 'hits') hit) AS kinds
    FROM last WHERE result IN ('개인정보 맞음', '개인정보 아님')
"""


@router.get("/security", summary="기간별 보안 통계")
def get_security_stats(
    start: date, end: date, source: Source | None = None
) -> SecurityStats:
    """start부터 end까지(그날도 포함, 한국 시간) 가드레일에 걸린 것을 센다.

    source로 질문이나 MCP 하나만 셀 수 있다. 오탐 판단은 한 사람의 하루치를 묶어서 하므로
    하나만 세면 넣지 않는다.
    """
    days = count_days(start, end)
    if start.toordinal() <= days:
        raise HTTPException(422, "날짜를 확인해 주세요")
    period = {
        "before": start - timedelta(days=days),
        "start": start,
        "until": end + timedelta(days=1),
        "source": source,
    }
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(f"{LOGS} SELECT day, {SUMS} FROM logs GROUP BY day", period)
        by_day = {row["day"]: GuardDay(**row) for row in cur}
        cur.execute(
            f"""
            {LOGS}
            SELECT team AS name, {SUMS},
                   (SELECT kind FROM logs k, jsonb_object_keys(k.personal_info) kind
                    WHERE k.team = logs.team AND k.is_current
                    GROUP BY kind ORDER BY count(*) DESC, kind LIMIT 1) AS top_kind
            FROM logs WHERE is_current GROUP BY team ORDER BY team
            """,
            period,
        )
        teams = [GuardTeam(**row) for row in cur]
        cur.execute(
            f"""
            {LOGS}, found AS (
                SELECT jsonb_object_keys(personal_info) AS name, is_current,
                       is_blocked, is_masked, false AS is_logged FROM logs
                UNION ALL
                SELECT jsonb_object_keys(logged_info), is_current, false, false, true
                FROM logs
            )
            SELECT name,
                   count(*) FILTER (WHERE is_current AND is_blocked) AS blocked,
                   count(*) FILTER (WHERE is_current AND is_masked) AS masked,
                   count(*) FILTER (WHERE is_current AND is_logged) AS logged,
                   count(*) FILTER (WHERE NOT is_current AND NOT is_logged) AS previous
            FROM found GROUP BY name
            """,
            period,
        )
        kinds = {row["name"]: Kind(**row) for row in cur}
        # AI 판단 항목은 저장만 하고 아직 검사하지 않는다
        cur.execute(
            """
            SELECT name, built_in, method <> 'ai' AND EXISTS (
                SELECT 1 FROM guardrail_members WHERE item_id = i.id) AS is_checked
            FROM guardrail_items i
            """
        )
        for row in cur:
            name = LOG_NAMES.get(row["built_in"], row["name"])
            kind = kinds.setdefault(name, Kind(name=name))
            # 이름, 주소, 기밀은 찾는 서버가 연결되어 있어야 검사한다
            is_off = row["built_in"] in NEED_PII and not gateway.PII_URL
            kind.is_checked |= row["is_checked"] and not is_off
        if source is None:
            cur.execute(JUDGED, period)
        judged = cur.fetchall()

    def total(is_current: bool) -> PeriodSum:
        picked = [d for day, d in by_day.items() if (day >= start) == is_current]
        reviews = [r["is_wrong"] for r in judged if r["is_current"] == is_current]
        return PeriodSum(
            requests=sum(d.requests for d in picked),
            blocked=sum(d.blocked for d in picked),
            masked=sum(d.masked for d in picked),
            judged=len(reviews),
            wrong=sum(reviews),
        )

    for review in judged:
        for name in review["kinds"] if review["is_current"] else []:
            kind = kinds.setdefault(name, Kind(name=name))
            kind.judged += 1
            kind.wrong += review["is_wrong"]
    every_day = [start + timedelta(days=i) for i in range(days)]
    return SecurityStats(
        current=total(True),
        previous=total(False),
        days=[by_day.get(day) or GuardDay(day=day) for day in every_day],
        kinds=sorted(kinds.values(), key=lambda k: (-k.blocked - k.masked, k.name)),
        teams=teams,
    )


@router.get("/security/requests", summary="가드레일에 걸린 질문과 MCP 호출 목록")
def list_hits(
    start: date,
    end: date,
    result: Literal["found", "blocked", "masked", "logged"] = "found",
    kind: Annotated[str | None, Query(max_length=100)] = None,
    team: Annotated[list[str] | None, Query(max_length=1000)] = None,  # 부서 이름들
    source: Source | None = None,
    limit: Annotated[int, Query(ge=1, le=MAX_ROWS)] = MAX_HITS,
) -> GuardHits:
    """보안통계의 숫자를 이루는 질문과 MCP 호출. 세는 방법이 같아 total이 통계의 숫자와 맞는다.

    found는 막거나 가린 질문이다. logged는 기록만 한 값이 있는 질문이고, 막거나 가린
    질문일 수도 있다.
    """
    count_days(start, end)
    for value in (kind, *(team or [])):
        if value and "\x00" in value:
            raise HTTPException(422, "쓸 수 없는 글자가 있습니다")
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            f"""
            {LOGS}
            SELECT l.*, l.created_at AS at, COALESCE(s.name, k.name) AS service,
                   count(*) OVER () AS total
            FROM logs l
            JOIN api_keys k ON k.id = l.api_key_id
            LEFT JOIN services s ON s.id = k.service_id
            WHERE CASE %(result)s::text
                      WHEN 'blocked' THEN is_blocked
                      WHEN 'masked' THEN is_masked
                      WHEN 'logged' THEN logged_info IS NOT NULL
                      ELSE is_blocked OR is_masked
                  END
              AND (%(kind)s::text IS NULL OR jsonb_exists(
                  CASE WHEN %(result)s::text = 'logged'
                       THEN logged_info ELSE personal_info END, %(kind)s::text))
              AND (%(teams)s::text[] IS NULL OR team = ANY(%(teams)s))
            ORDER BY l.created_at DESC, l.id LIMIT %(limit)s
            """,
            {
                "before": start,
                "start": start,
                "until": end + timedelta(days=1),
                "result": result,
                "kind": kind,
                "teams": team,
                "source": source,
                "limit": limit,
            },
        )
        rows = cur.fetchall()
    return GuardHits(
        total=rows[0]["total"] if rows else 0, hits=[GuardHit(**row) for row in rows]
    )
