"""보안총괄의 키 관리 현황. 키를 바꾸거나 폐기하는 일은 키 관리 화면에서 한다."""

from datetime import datetime
from typing import Literal, get_args

from psycopg.sql import SQL
from pydantic import BaseModel

from app.auth import CAN_LOG_IN
from app.providers import ProviderName

SOON_DAYS = 7  # 만료가 이만큼 남으면 알린다. 콘솔의 키 관리 화면과 같다
UNUSED_DAYS = 30  # 이만큼 안 쓴 키를 알린다. 만료된 키도 이만큼만 보여준다

# 중지된 직원의 키는 중지된 동안 막히지만 폐기된 것은 아니어서, 중지가 풀리면 다시 쓸 수 있다.
# 명단에서 퇴사 처리하면 키도 폐기되지만, 기간 없이 중지만 한 사람의 키는 폐기할지 정하도록 알린다.
# 기간을 정한 중지는 돌아올 사람이라 알리지 않는다
Problem = Literal["중지된 직원", "만료됨", "곧 만료", "미사용", "만료일 없음"]


class KeyToCheck(BaseModel):
    """확인할 키. 키를 보는 권한이 없는 사람도 보므로 키의 앞부분은 보내지 않는다."""

    id: int
    name: str
    team: str
    employee: str | None  # 직원용 키의 주인. 서비스의 키면 비어 있다
    expires_at: datetime | None
    last_used_at: datetime | None  # 최근 30일 안에 쓴 것만 찾는다
    problems: list[Problem]


class CompanyKey(BaseModel):
    """AI 회사에서 받은 키"""

    provider: str
    updated_at: datetime | None  # 비어 있으면 별칭에 연결한 모델이 있는데 키가 없다


class KeyStatus(BaseModel):
    working: int  # 지금 쓸 수 있는 Prism 키
    issued: int  # 최근 7일(한국 시각, 오늘 포함)에 발급한 키. 교체해 만든 것도 센다
    revoked: int  # 같은 동안 폐기한 키
    to_check: list[KeyToCheck]
    companies: list[CompanyKey]


# 로그인으로 쓰는 개발 도구의 키는 사람이 발급한 것이 아니어서 세지 않는다
KEYS = SQL(
    """
    WITH used AS (
        SELECT api_key_id, max(created_at) AS last_used_at
        FROM (SELECT api_key_id, created_at FROM request_logs
              UNION ALL SELECT api_key_id, created_at FROM mcp_call_logs) logs
        WHERE created_at > now() - make_interval(days => %(unused)s)
        GROUP BY api_key_id
    ), keys AS (
        SELECT k.id, k.name, k.expires_at, k.created_at, k.replaced_at,
               t.name AS team, used.last_used_at,
               (SELECT a.name FROM login_accounts a WHERE a.id = k.account_id)
                   AS employee,
               EXISTS (SELECT 1 FROM login_accounts WHERE id = k.account_id
                         AND suspended_through IS NULL AND NOT {})
                   AS is_suspended,
               COALESCE(k.expires_at <= now(), false) AS is_expired
        FROM api_keys k
        JOIN teams t ON t.id = k.team_id
        LEFT JOIN used ON used.api_key_id = k.id
        -- 꺼 둔 키는 이미 막혀 있어 확인할 것이 없다
        WHERE k.tool IS NULL AND k.revoked_at IS NULL AND k.disabled_at IS NULL
    )
    SELECT id, name, team, employee, expires_at, last_used_at, array_remove(ARRAY[
        CASE WHEN NOT is_expired AND is_suspended THEN '중지된 직원' END,
        -- 교체한 키는 새 키가 있으므로 만료되는 것이 맞다
        CASE WHEN is_expired AND replaced_at IS NULL
              AND expires_at > now() - make_interval(days => %(unused)s)
             THEN '만료됨' END,
        CASE WHEN NOT is_expired AND replaced_at IS NULL
              AND expires_at <= now() + make_interval(days => %(soon)s)
             THEN '곧 만료' END,
        CASE WHEN NOT is_expired AND replaced_at IS NULL AND last_used_at IS NULL
              AND created_at <= now() - make_interval(days => %(unused)s)
             THEN '미사용' END,
        CASE WHEN expires_at IS NULL THEN '만료일 없음' END
    ], NULL) AS problems
    FROM keys ORDER BY id
    """
).format(CAN_LOG_IN)

COUNTS = SQL(
    """
    SELECT count(*) FILTER (WHERE revoked_at IS NULL AND disabled_at IS NULL
               AND (expires_at IS NULL OR expires_at > now())
               -- 중지된 직원의 키는 게이트웨이가 막는다
               AND NOT EXISTS (SELECT 1 FROM login_accounts
                               WHERE id = k.account_id AND NOT {})) AS working,
           count(*) FILTER (WHERE created_at >= week.start) AS issued,
           count(*) FILTER (WHERE revoked_at >= week.start) AS revoked
    FROM api_keys k, (SELECT ((now() AT TIME ZONE 'Asia/Seoul')::date - 6)::timestamp
                          AT TIME ZONE 'Asia/Seoul' AS start) week
    WHERE tool IS NULL
    """
).format(CAN_LOG_IN)


def read_keys(cur) -> KeyStatus:
    """cur는 dict_row로 연 것이어야 한다."""
    cur.execute(KEYS, {"soon": SOON_DAYS, "unused": UNUSED_DAYS})
    to_check = [KeyToCheck(**row) for row in cur.fetchall() if row["problems"]]
    cur.execute(COUNTS)
    counts = cur.fetchone()
    cur.execute(
        """
        SELECT provider, k.updated_at
        FROM provider_keys k
        FULL JOIN (SELECT DISTINCT provider FROM models
                   WHERE is_enabled AND provider = ANY(%s)
                     -- 별칭이 부르지 않는 모델은 켜져 있어도 쓰이지 않아 키가 없어도 된다
                     AND (id IN (SELECT model_id FROM model_aliases)
                          OR id IN (SELECT model_id FROM model_fallbacks))
                  ) used USING (provider)
        ORDER BY provider
        """,
        (list(get_args(ProviderName)),),
    )
    companies = [CompanyKey(**row) for row in cur.fetchall()]
    return KeyStatus(**counts, to_check=to_check, companies=companies)
