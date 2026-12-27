"""budgets 표를 읽고 쓰고, 게이트웨이가 쓰는 monthly_usages 표를 읽기만 한다. 표 설명은 docs/budget-limits.md에 있다."""

import atexit
import os
from datetime import date
from decimal import Decimal
from functools import cache

import psycopg
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

# 표의 종류마다 대상을 가리키는 칸이 다르다.
TARGET = {"organization": "organization_id", "member_default": "organization_id", "user": "user_id"}


def check_connection(pool: ConnectionPool, conn: psycopg.Connection) -> None:
    """끊긴 연결을 만나면 놀고 있는 연결도 한 번에 확인해서 버린다.

    하나씩 버리면 DB가 다시 켜진 뒤 첫 요청이 몇 초씩 기다린다.
    """
    try:
        ConnectionPool.check_connection(conn)
    except psycopg.OperationalError:
        pool.check()
        raise


@cache
def pool(url: str) -> ConnectionPool:
    """DB 연결을 닫지 않고 다시 쓴다. 요청마다 새로 여는 것보다 빠르다."""
    new = ConnectionPool(
        url,
        min_size=1,
        max_size=10,
        timeout=5,
        open=True,
        check=lambda conn: check_connection(new, conn),
        # 잠긴 줄을 3초 넘게 기다리면 포기한다. 기다리는 요청이 연결을 모두 차지하지 않게 한다.
        kwargs={"row_factory": dict_row, "connect_timeout": 3, "options": "-c lock_timeout=3000"},
    )
    atexit.register(new.close)
    return new


def connect():
    """with로 쓰면 끝날 때 저장하고, 중간에 오류가 나면 모두 되돌린다."""
    return pool(os.environ["DATABASE_URL"]).connection()


def current(budget_type: str, only_targets: bool = False) -> str:
    """%(month)s에 적용되는 한도를 대상마다 한 줄씩 찾는 SQL.

    시작 달이 가장 늦은 줄을 쓰고, 시작 달이 같으면 나중에 더한 줄을 쓴다.
    only_targets면 %(targets)s에 있는 대상만 본다.
    """
    target = TARGET[budget_type]
    only = f"AND {target} = ANY(%(targets)s)" if only_targets else ""
    return f"""SELECT DISTINCT ON ({target}) {target} AS target_id, monthly_limit_krw, start_month
               FROM budgets
               WHERE budget_type = '{budget_type}' AND start_month <= %(month)s {only}
               ORDER BY {target}, start_month DESC, id DESC"""


def amounts(conn: psycopg.Connection, budget_type: str, month: date, targets: list[int]) -> dict[int, Decimal]:
    """대상들의 그 달 한도를 대상 번호마다 하나씩 돌려준다. 지운 개인 한도는 넣지 않는다."""
    rows = conn.execute(current(budget_type, only_targets=True), {"month": month, "targets": targets})
    return {row["target_id"]: row["monthly_limit_krw"] for row in rows if row["monthly_limit_krw"] is not None}


def later_months(conn: psycopg.Connection, month: date) -> set[date]:
    """그 달보다 뒤에 조직 월 한도가 바뀌는 달."""
    rows = conn.execute(
        "SELECT DISTINCT start_month FROM budgets WHERE budget_type = 'organization' AND start_month > %s", [month]
    )
    return {row["start_month"] for row in rows}


def later_user_months(conn: psycopg.Connection, user_id: int, month: date) -> list[date]:
    """그 달보다 뒤에 개인 한도가 바뀌는 달. "이번 달만" 증액을 승인하면 생긴다."""
    rows = conn.execute(
        """SELECT DISTINCT start_month FROM budgets
           WHERE budget_type = 'user' AND user_id = %s AND start_month > %s ORDER BY start_month""",
        [user_id, month],
    )
    return [row["start_month"] for row in rows]


def organization_budgets(conn: psycopg.Connection, month: date) -> dict[int, dict]:
    """모든 조직의 한도, 예약된 한도, 쓴 금액을 쿼리 하나로 읽는다. used_krw는 하위 조직까지 더한 값이다."""
    rows = conn.execute(
        f"""WITH current AS ({current("organization")}),
            later AS (
                SELECT DISTINCT ON (organization_id, start_month) organization_id, start_month, monthly_limit_krw
                FROM budgets
                WHERE budget_type = 'organization' AND start_month > %(month)s
                ORDER BY organization_id, start_month, id DESC
            ),
            scheduled AS (
                SELECT organization_id, json_agg(json_build_object(
                    'start_month', to_char(start_month, 'YYYY-MM'),
                    'monthly_limit_krw', monthly_limit_krw::bigint
                ) ORDER BY start_month) AS list
                FROM later GROUP BY organization_id
            ),
            used AS (
                SELECT organization_id, sum(used_krw) AS used_krw
                FROM monthly_usages WHERE month = %(month)s GROUP BY organization_id
            )
            SELECT o.id, o.parent_id, o.name, current.monthly_limit_krw, current.start_month,
                   coalesce(scheduled.list, '[]') AS scheduled, coalesce(used.used_krw, 0) AS used_krw
            FROM organizations o
            LEFT JOIN current ON current.target_id = o.id
            LEFT JOIN scheduled ON scheduled.organization_id = o.id
            LEFT JOIN used ON used.organization_id = o.id
            ORDER BY o.id""",
        {"month": month},
    ).fetchall()
    result = {row["id"]: row for row in rows}
    for id, own in [(row["id"], row["used_krw"]) for row in rows]:
        parent_id = result[id]["parent_id"]
        while parent_id is not None:
            result[parent_id]["used_krw"] += own
            parent_id = result[parent_id]["parent_id"]
    return result


def user_budgets(conn: psycopg.Connection, organization_id: int, month: date) -> list[dict]:
    """한 조직의 한도와 직원별 한도, 쓴 금액을 쿼리 하나로 읽는다.

    직원마다 한 줄이고, 직원이 없는 조직은 user_id가 빈 한 줄이다. 없는 조직이면 빈 목록이다.
    직원이 쓴 금액은 그 달에 다른 조직에서 쓴 것까지 더한다. 개인 한도는 사람을 따라다니기 때문이다.
    """
    return conn.execute(
        f"""WITH own AS ({current("user")})
            SELECT o.id AS organization_id, o.name AS organization_name,
                   (SELECT monthly_limit_krw FROM ({current("organization")}) c WHERE target_id = o.id)
                       AS organization_limit_krw,
                   (SELECT monthly_limit_krw FROM ({current("member_default")}) c WHERE target_id = o.id)
                       AS member_default_krw,
                   u.id AS user_id, u.name AS user_name, own.monthly_limit_krw AS own_limit_krw,
                   coalesce((SELECT sum(used_krw) FROM monthly_usages m
                             WHERE m.user_id = u.id AND m.month = %(month)s), 0) AS used_krw
            FROM organizations o
            LEFT JOIN users u ON u.organization_id = o.id
            LEFT JOIN own ON own.target_id = u.id
            WHERE o.id = %(organization_id)s
            ORDER BY u.id""",
        {"month": month, "organization_id": organization_id},
    ).fetchall()


def add(
    conn: psycopg.Connection,
    budget_type: str,
    target_id: int,
    monthly_limit_krw: int | None,
    start_month: date,
    created_by: int,
) -> None:
    conn.execute(
        f"""INSERT INTO budgets (budget_type, {TARGET[budget_type]}, monthly_limit_krw, start_month, created_by)
            VALUES (%s, %s, %s, %s, %s)""",
        [budget_type, target_id, monthly_limit_krw, start_month, created_by],
    )


def organizations(conn: psycopg.Connection) -> dict[int, dict]:
    rows = conn.execute("SELECT id, parent_id, name FROM organizations ORDER BY id")
    return {row["id"]: row for row in rows}


def member_ids(conn: psycopg.Connection, organization_ids: list[int]) -> list[int]:
    rows = conn.execute("SELECT id FROM users WHERE organization_id = ANY(%s)", [organization_ids])
    return [row["id"] for row in rows]


def lock_organizations(conn: psycopg.Connection, ids: list[int]) -> None:
    """한도 합계를 검사하고 저장하는 사이에 다른 요청이 끼어들지 못하게 조직 줄을 잠근다.

    번호 순서로 잠가야 두 요청이 서로를 기다리며 멈추는 일이 없다.
    """
    conn.execute("SELECT id FROM organizations WHERE id = ANY(%s) ORDER BY id FOR NO KEY UPDATE", [ids])
