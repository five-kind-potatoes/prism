"""증액 신청 표(approval_requests, budget_requests, approval_steps)를 읽고 쓴다. 표 설명은 docs/budget-requests.md에 있다."""

from datetime import date

import psycopg

from app import budget_store as store

# 신청 한 줄과 지금 누구 차례인지. 대기 중인 신청은 직원의 지금 조직을 따른다(인사이동하면 새 팀장에게 간다).
# 팀장이 없거나 팀장 본인의 신청이면 AX 관리자 차례가 된다.
# 증액 말고 다른 신청도 자기 표(details)와 칸(columns)만 바꿔서 함께 쓴다.
def requests_sql(columns: str, details: str) -> str:
    return f"""
    SELECT r.id, r.user_id, u.name AS user_name, o.id AS organization_id, o.name AS organization_name,
           r.reason, r.status, r.created_at, r.closed_at,
           {columns}, step.id AS step_id,
           CASE WHEN step.approver_role = 'team_lead' AND EXISTS (
                    SELECT 1 FROM users l WHERE l.organization_id = o.id AND l.role = 'team_lead' AND l.id <> r.user_id
                ) THEN 'team_lead'
                WHEN step.id IS NOT NULL THEN 'admin' END AS approver_role
    FROM approval_requests r
    JOIN {details} d ON d.approval_request_id = r.id
    JOIN users u ON u.id = r.user_id
    JOIN organizations o ON o.id = CASE WHEN r.status = 'pending' THEN u.organization_id ELSE r.organization_id END
    LEFT JOIN LATERAL (
        SELECT id, approver_role FROM approval_steps s
        WHERE s.approval_request_id = r.id AND s.status = 'pending' AND r.status = 'pending'
        ORDER BY step_order LIMIT 1
    ) step ON true"""


REQUESTS = requests_sql("d.requested_amount_krw, d.approved_amount_krw, d.period, d.ends_on", "budget_requests")


def find_requests(
    conn: psycopg.Connection,
    request_id: int | None,
    organization_id: int | None,
    status: str | None,
    limit: int,
    sql: str = REQUESTS,
    **values,
) -> list[dict]:
    """조건에 맞는 신청을 새것부터 읽는다. None인 조건은 보지 않는다."""
    return conn.execute(
        f"""{sql}
            WHERE (%(id)s::bigint IS NULL OR r.id = %(id)s)
              AND (%(organization_id)s::bigint IS NULL OR o.id = %(organization_id)s)
              AND (%(status)s::text IS NULL OR r.status = %(status)s)
            ORDER BY r.created_at DESC, r.id DESC LIMIT %(limit)s""",
        {"id": request_id, "organization_id": organization_id, "status": status, "limit": limit} | values,
    ).fetchall()


def lock_request(conn: psycopg.Connection, request_id: int) -> None:
    """두 사람이 같은 신청을 동시에 처리하지 못하게 한다."""
    conn.execute("SELECT id FROM approval_requests WHERE id = %s FOR UPDATE", [request_id])


def steps(conn: psycopg.Connection, request_ids: list[int]) -> dict[int, list[dict]]:
    rows = conn.execute(
        """SELECT s.approval_request_id, s.approver_role, s.status, s.comment, s.decided_at, u.name AS decided_by_name
           FROM approval_steps s LEFT JOIN users u ON u.id = s.decided_by
           WHERE s.approval_request_id = ANY(%s) ORDER BY s.step_order""",
        [request_ids],
    )
    result = {id: [] for id in request_ids}
    for row in rows:
        result[row.pop("approval_request_id")].append(row)
    return result


def user_usages(conn: psycopg.Connection, user_ids: list[int], month: date) -> dict[int, dict]:
    """직원마다 그 달에 쓴 금액과, 그 전 석 달 가운데 쓴 기록이 있는 달의 평균."""
    rows = conn.execute(
        """SELECT user_id, coalesce(sum(used_krw) FILTER (WHERE month = %(month)s), 0) AS used_krw,
                  sum(used_krw) FILTER (WHERE month < %(month)s)
                      / nullif(count(DISTINCT month) FILTER (WHERE month < %(month)s), 0) AS average_krw
           FROM monthly_usages
           WHERE user_id = ANY(%(users)s) AND month BETWEEN %(month)s::date - interval '3 months' AND %(month)s
           GROUP BY user_id""",
        {"users": user_ids, "month": month},
    )
    return {row["user_id"]: row for row in rows}


def personal_limit_sums(conn: psycopg.Connection, month: date) -> dict[int, int]:
    """조직마다 바로 속한 직원의 개인 한도를 더한 값. 기본 한도를 쓰는 직원은 세지 않는다."""
    rows = conn.execute(
        f"""SELECT u.organization_id, sum(own.monthly_limit_krw) AS total
            FROM ({store.current("user")}) own JOIN users u ON u.id = own.target_id
            WHERE own.monthly_limit_krw IS NOT NULL GROUP BY u.organization_id""",
        {"month": month},
    )
    return {row["organization_id"]: int(row["total"]) for row in rows}


def decide_step(conn: psycopg.Connection, step_id: int, status: str, me: int, comment: str | None) -> None:
    conn.execute(
        "UPDATE approval_steps SET status = %s, decided_by = %s, comment = %s, decided_at = now() WHERE id = %s",
        [status, me, comment, step_id],
    )


def add_admin_step(conn: psycopg.Connection, request_id: int) -> None:
    conn.execute(
        """INSERT INTO approval_steps (approval_request_id, step_order, approver_role)
           SELECT %(id)s, max(step_order) + 1, 'admin' FROM approval_steps WHERE approval_request_id = %(id)s""",
        {"id": request_id},
    )


def set_approved_amount(conn: psycopg.Connection, request_id: int, amount: int, ends_on: date | None) -> None:
    conn.execute(
        "UPDATE budget_requests SET approved_amount_krw = %s, ends_on = %s WHERE approval_request_id = %s",
        [amount, ends_on, request_id],
    )


def close(conn: psycopg.Connection, request_id: int, organization_id: int, status: str) -> None:
    conn.execute(
        "UPDATE approval_requests SET status = %s, organization_id = %s, closed_at = now() WHERE id = %s",
        [status, organization_id, request_id],
    )
