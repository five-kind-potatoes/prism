"""고성능 업무 신청 API가 읽는 다른 담당의 자료. 진짜 표가 dev에 들어오면 이 파일만 바꾼다.

models는 AI 모델관리(A4-3), work_usages는 게이트웨이가 담당한다. 지금은 db/dev/temp_models_work_usages.sql의 표를 읽는다.
"""

from datetime import date
from decimal import Decimal

import psycopg


def is_high_tier_on(conn: psycopg.Connection) -> bool:
    """켜져 있는 고성능 모델이 하나라도 있는지."""
    return conn.execute("SELECT EXISTS (SELECT 1 FROM models WHERE tier = 'high' AND is_active) AS is_on").fetchone()["is_on"]


def extra_costs(conn: psycopg.Connection, user_ids: list[int], month: date) -> dict[tuple[int, int], Decimal]:
    """(직원, 업무)마다 지난달까지 석 달 동안 쓴 양을 고성능 모델로 답했다면 한 달에 더 들었을 금액.

    쓴 기록이 있는 달의 평균이다. 고성능 모델이 여럿이면 가장 비싼 것으로 계산해서 실제보다 적게 보이지 않게 한다.
    기록이 없거나 켜진 고성능 모델이 없으면 넣지 않는다.
    """
    rows = conn.execute(
        """SELECT user_id, work_type_id, greatest(sum(high.cost - used_krw), 0) / count(*) AS extra_krw
           FROM work_usages w CROSS JOIN LATERAL (
               SELECT max(w.input_tokens * m.input_price_krw + w.output_tokens * m.output_price_krw) / 1000000 AS cost
               FROM models m WHERE m.tier = 'high' AND m.is_active
           ) high
           WHERE user_id = ANY(%(users)s) AND high.cost IS NOT NULL
             AND month >= %(month)s::date - interval '3 months' AND month < %(month)s
           GROUP BY user_id, work_type_id""",
        {"users": user_ids, "month": month},
    )
    return {(row["user_id"], row["work_type_id"]): row["extra_krw"] for row in rows}
