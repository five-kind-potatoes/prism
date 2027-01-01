"""보안통계. 가드레일에 걸린 질문을 날짜, 종류, 팀별로 센다."""

from datetime import date, timedelta

from fastapi import APIRouter, Depends, HTTPException
from psycopg.rows import dict_row
from pydantic import BaseModel

from app.auth import require_admin
from app.db import connect
from app.stats import count_days

router = APIRouter(
    prefix="/stats", dependencies=[Depends(require_admin)], tags=["통계"]
)


class GuardSum(BaseModel):
    """걸린 질문의 수. 세는 방법은 stats.py와 같다."""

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


class GuardTeam(GuardSum):
    name: str
    top_kind: str | None  # 가장 많이 걸린 종류


class SecurityStats(BaseModel):
    current: PeriodSum
    previous: PeriodSum  # 바로 앞의 같은 날짜 수
    days: list[GuardDay]  # 질문이 없는 날도 0으로 넣는다
    kinds: list[Kind]
    teams: list[GuardTeam]


# 팀은 직원의 소속 팀이다. 여러 팀이 함께 쓰는 서비스가 있어 돈을 낸 팀으로는 알 수 없다.
# 직원을 모르면 돈을 낸 팀으로 센다
LOGS = """
    WITH logs AS MATERIALIZED (
        SELECT day, day >= %(start)s::date AS is_current, t.name AS team,
               r.personal_info, r.logged_info,
               r.error_code IS NOT DISTINCT FROM 'personal_info_blocked' AS is_blocked,
               r.personal_info IS NOT NULL
                   AND r.error_code IS DISTINCT FROM 'personal_info_blocked' AS is_masked
        FROM request_logs r
        LEFT JOIN login_accounts a ON a.employee_no = lower(NULLIF(r.user_id, ''))
        JOIN teams t ON t.id = COALESCE(a.team_id, r.team_id)
        CROSS JOIN LATERAL (
            SELECT (r.created_at AT TIME ZONE 'Asia/Seoul')::date AS day) d
        WHERE r.created_at >= %(before)s::date::timestamp AT TIME ZONE 'Asia/Seoul'
          AND r.created_at < %(until)s::date::timestamp AT TIME ZONE 'Asia/Seoul'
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
def get_security_stats(start: date, end: date) -> SecurityStats:
    """start부터 end까지(그날도 포함, 한국 시간) 가드레일에 걸린 질문을 센다."""
    days = count_days(start, end)
    if start.toordinal() <= days:
        raise HTTPException(422, "날짜를 확인해 주세요")
    period = {
        "before": start - timedelta(days=days),
        "start": start,
        "until": end + timedelta(days=1),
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
