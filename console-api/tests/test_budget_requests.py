"""증액 신청 API 시험. 준비 과정과 돌리는 법은 test_budgets.py와 같다."""

from concurrent.futures import ThreadPoolExecutor
from datetime import date

import psycopg
import pytest

from app import budgets_api
from tests.test_budgets import (  # noqa: F401  clean과 database는 시험마다 저절로 쓰인다
    ADMIN,
    DEV,
    HQ,
    KIM,
    LEAD,
    LEE,
    MARKETING,
    OTHER_LEAD,
    PARK,
    SERVER,
    SQL,
    assert_error,
    clean,
    client,
    database,
    set_default,
    set_org,
    set_user,
    use,
    users,
)


def execute(sql, values=()):
    with psycopg.connect(f"{SERVER}/prism_test") as conn:
        cursor = conn.execute(sql, values)
        return cursor.fetchall() if cursor.description else None


def request(user, amount=20_000, period="permanent", organization=DEV, steps=("team_lead",)):
    """직원이 신청한 것처럼 넣는다. 신청하는 화면(C3-4)은 아직 없다."""
    id = execute(
        """INSERT INTO approval_requests (request_type, user_id, organization_id, reason)
           VALUES ('budget', %s, %s, '업무가 늘었습니다.') RETURNING id""",
        [user, organization],
    )[0][0]
    execute("INSERT INTO budget_requests (approval_request_id, requested_amount_krw, period) VALUES (%s, %s, %s)", [id, amount, period])
    for order, role in enumerate(steps, 1):
        execute("INSERT INTO approval_steps (approval_request_id, step_order, approver_role) VALUES (%s, %s, %s)", [id, order, role])
    return id


def call(method, path="", body=None, user=LEAD):
    headers = {} if user is None else {"X-User-Id": str(user)}
    return client.request(method, f"/api/admin/budget-requests{path}", json=body, headers=headers)


def approve(id, amount=20_000, user=LEAD, **body):
    return call("POST", f"/{id}/approve", {"approved_amount_krw": amount} | body, user)


def reject(id, reason="근거가 부족합니다.", user=LEAD):
    return call("POST", f"/{id}/reject", {"reason": reason}, user)


def limit_in(month, user=KIM, organization=DEV):
    """그 달에 게이트웨이가 볼 한도."""
    response = client.get(
        f"/api/admin/budgets/users?organization_id={organization}&month={month}", headers={"X-User-Id": str(ADMIN)}
    )
    found = next(u for u in response.json()["users"] if u["user_id"] == user)
    return found["monthly_limit_krw"], found["source"]


@pytest.fixture
def limits():
    set_org(HQ, 1_000_000)
    set_org(DEV, 200_000)
    set_org(MARKETING, 100_000)
    set_default(DEV, 30_000)
    set_default(MARKETING, 30_000)


def test_목록에_평소_사용량과_팀의_남은_한도와_차례가_나온다(limits):
    use(KIM, DEV, 27_000)
    use(KIM, DEV, 10_000, "2026-11-01")
    use(KIM, DEV, 20_001, "2026-10-01")
    use(KIM, DEV, 900_000, "2026-08-01")  # 석 달보다 앞은 세지 않는다
    id = request(KIM)
    [row] = call("GET").json()
    assert row.pop("created_at")
    assert row == {
        "request_id": id,
        "user_id": KIM,
        "user_name": "김개발",
        "organization_id": DEV,
        "organization_name": "개발팀",
        "requested_amount_krw": 20_000,
        "approved_amount_krw": None,
        "period": "permanent",
        "ends_on": None,
        "reason": "업무가 늘었습니다.",
        "status": "pending",
        "closed_at": None,
        "approver_role": "team_lead",
        "is_my_turn": True,
        "monthly_limit_krw": 30_000,
        "used_krw": 27_000,
        "usage_percent": 90,
        "limit_step": 90,
        "average_used_krw": 15_001,
        "team_limit_name": "개발팀",
        "team_left_krw": 173_000,
        "max_increase_krw": 170_000,
        "steps": [{"approver_role": "team_lead", "status": "pending", "decided_by_name": None, "comment": None, "decided_at": None}],
    }


def test_본인_차례인_신청이_먼저_나오고_상태와_조직으로_거른다(limits):
    lead, kim, park = request(LEAD), request(KIM), request(PARK, organization=MARKETING)
    assert reject(kim).status_code == 200

    def ids(query="", user=ADMIN):
        return [row["request_id"] for row in call("GET", query, user=user).json()]

    assert ids() == [lead, park, kim]  # 팀장 본인의 신청은 AX 관리자 차례다
    assert ids("?status=pending") == [lead, park]
    assert ids("?status=rejected") == [kim]
    assert ids(f"?organization_id={MARKETING}") == [park]
    assert ids(user=LEAD) == [kim, lead]
    assert ids(user=OTHER_LEAD) == [park]
    assert ids("?status=approved") == []


def test_계속_늘리면_이번_달부터_한도가_늘어난다(limits):
    result = approve(request(KIM), comment=" 좋아요 ")
    assert result.status_code == 200
    body = result.json()
    assert (body["status"], body["approved_amount_krw"], body["ends_on"]) == ("approved", 20_000, None)
    assert (body["is_my_turn"], body["approver_role"], body["monthly_limit_krw"]) == (False, None, 50_000)
    assert (body["steps"][0]["decided_by_name"], body["steps"][0]["comment"]) == ("개발팀장", "좋아요")
    assert limit_in("2026-12") == limit_in("2027-05") == (50_000, "user")


def test_이번_달만_늘리면_다음_달에_원래_한도로_돌아간다(limits):
    body = approve(request(KIM, 30_000, "this_month"), 10_000).json()
    assert (body["requested_amount_krw"], body["approved_amount_krw"], body["ends_on"]) == (30_000, 10_000, "2026-12-31")
    assert limit_in("2026-12") == (40_000, "user")
    assert limit_in("2027-01") == (30_000, "member_default")

    set_user(LEE, 50_000)
    approve(request(LEE, period="this_month"))
    assert (limit_in("2026-12", LEE), limit_in("2027-01", LEE)) == ((70_000, "user"), (50_000, "user"))


def test_이번_달만_늘린_뒤_또_늘리거나_직접_정해도_맞다(limits):
    approve(request(KIM, period="this_month"))
    approve(request(KIM, 5_000, "this_month"), 5_000)
    assert (limit_in("2026-12")[0], limit_in("2027-01")[0]) == (55_000, 30_000)
    approve(request(KIM, 10_000), 10_000)  # 계속
    assert (limit_in("2026-12")[0], limit_in("2027-01")[0]) == (65_000, 40_000)
    set_user(KIM, 45_000)  # 직접 정하면 다음 달에도 그대로다
    assert limit_in("2026-12") == limit_in("2027-01") == (45_000, "user")

    approve(request(LEE, period="this_month"))
    client.delete(f"/api/admin/budgets/users/{LEE}", headers={"X-User-Id": str(ADMIN)})
    assert limit_in("2026-12", LEE) == limit_in("2027-01", LEE) == (30_000, "member_default")


def test_12월_31일까지_늘리고_해가_바뀐다(limits, monkeypatch):
    monkeypatch.setattr(budgets_api, "this_month", lambda: date(2027, 2, 1))
    assert approve(request(KIM, period="this_month")).json()["ends_on"] == "2027-02-28"
    assert limit_in("2027-03")[0] == 30_000


def test_팀_한도가_부족하면_관리자에게_넘어간다(limits):
    set_org(MARKETING, 30_000)
    use(PARK, MARKETING, 27_000)
    id = request(PARK, organization=MARKETING)
    refused = approve(id, user=OTHER_LEAD)
    assert_error(refused, 409, "handover_required")
    assert "마케팅팀에 남은 한도가 3,000원" in refused.json()["error"]["message"]
    assert limit_in("2026-12", PARK, MARKETING)[0] == 30_000

    handed = approve(id, user=OTHER_LEAD, is_handover=True, comment="필요한 업무예요").json()
    assert (handed["status"], handed["approver_role"], handed["is_my_turn"]) == ("pending", "admin", False)
    assert [step["status"] for step in handed["steps"]] == ["handed_over", "pending"]
    assert_error(approve(id, user=OTHER_LEAD), 403, "permission_denied")

    assert_error(approve(id, user=ADMIN, is_handover=True), 409, "organization_limit_exceeded")
    set_org(MARKETING, 60_000)
    assert approve(id, user=ADMIN).json()["status"] == "approved"
    assert limit_in("2026-12", PARK, MARKETING)[0] == 50_000


def test_개인_한도의_합이_팀_한도를_넘어도_넘어간다(limits):
    set_user(LEE, 160_000)
    id = request(KIM)
    refused = approve(id)
    assert_error(refused, 409, "handover_required")
    assert "개인 한도의 합" in refused.json()["error"]["message"]
    assert limit_in("2026-12")[1] == "member_default"  # 넣었던 한도는 되돌린다
    assert approve(id, 10_000, is_handover=True).json()["status"] == "approved"  # 줄여서 맞으면 넘기지 않는다


def test_알려_준_최대_금액까지만_승인된다(limits):
    """목록의 max_increase_krw가 실제 승인 규칙과 같은지 본다."""

    def highest(id):
        return next(row for row in call("GET", user=ADMIN).json() if row["request_id"] == id)["max_increase_krw"]

    def check(user, expected, organization=DEV, lead=LEAD):
        id = request(user, 500_000, organization=organization)
        assert highest(id) == expected
        assert_error(approve(id, expected + 1, lead), 409, "handover_required")
        if expected:
            assert approve(id, expected, lead).status_code == 200
        else:
            reject(id, user=lead)

    use(PARK, MARKETING, 27_000)
    set_org(MARKETING, 30_000)
    check(PARK, 0, MARKETING, OTHER_LEAD)  # 3,000원 남았지만 개인 한도가 팀 한도를 넘게 된다
    set_user(LEE, 100_000)
    check(KIM, 70_000)  # 200,000 - 100,000 - 기본 한도 30,000
    set_org(DEV, 260_000)
    use(LEE, DEV, 230_000)
    check(KIM, 30_000)  # 개인 한도는 60,000원 더 되지만 팀에 30,000원만 남았다


def test_팀에_한도가_없으면_상위_조직의_남은_한도를_본다():
    set_org(HQ, 50_000)
    set_default(DEV, 30_000)
    use(PARK, MARKETING, 40_000)
    id = request(KIM)
    row = call("GET").json()[0]
    assert (row["team_limit_name"], row["team_left_krw"]) == ("본사", 10_000)
    assert_error(approve(id), 409, "handover_required")
    assert approve(id, 10_000).status_code == 200


def test_한도가_없는_직원은_늘릴_수_없다():
    id = request(KIM)
    assert_error(approve(id), 409, "no_limit")
    assert call("GET").json()[0]["team_left_krw"] is None
    set_user(KIM, 9_999_999_999)
    assert_error(approve(id), 422, "invalid_request")


def test_반려하면_한도는_그대로고_사유가_남는다(limits):
    id = request(KIM)
    for reason in ("", "  ", None, "가" * 501):
        assert_error(reject(id, reason), 422, "invalid_request")
    body = reject(id).json()
    assert (body["status"], body["steps"][0]["status"], body["steps"][0]["comment"]) == ("rejected", "rejected", "근거가 부족합니다.")
    assert limit_in("2026-12") == (30_000, "member_default")
    assert request(KIM) > id  # 반려된 뒤에는 다시 신청할 수 있다


def test_이미_처리되거나_취소된_신청은_결과를_알린다(limits):
    id = request(KIM)
    approve(id)
    for again in (approve(id), reject(id)):
        assert_error(again, 409, "already_closed")
        assert "이미 승인된" in again.json()["error"]["message"]
    canceled = request(LEE)
    execute("UPDATE approval_requests SET status = 'canceled', closed_at = now() WHERE id = %s", [canceled])
    assert "이미 취소된" in approve(canceled).json()["error"]["message"]
    assert limit_in("2026-12")[0] == 50_000


def test_차례가_아닌_사람은_처리할_수_없다(limits):
    id, own = request(KIM), request(LEAD)
    assert_error(call("GET", user=None), 401, "login_required")
    assert_error(call("GET", user=KIM), 403, "permission_denied")
    assert_error(call("GET", f"?organization_id={DEV}", user=OTHER_LEAD), 404, "not_found")
    for act in (approve, reject):
        assert_error(act(id, user=KIM), 403, "permission_denied")
        assert_error(act(id, user=ADMIN), 403, "permission_denied")
        assert_error(act(id, user=OTHER_LEAD), 404, "not_found")
        assert_error(act(own), 403, "permission_denied")
        assert_error(act(999_999), 404, "not_found")
    mine = request(ADMIN, organization=HQ)
    assert_error(approve(mine, user=ADMIN), 403, "permission_denied")
    assert approve(own, user=ADMIN).status_code == 200


def test_잘못된_금액은_거절한다(limits):
    id = request(KIM)
    for amount in (0, -1, 1.5, "1000", None, 20_001):
        assert_error(approve(id, amount), 422, "invalid_request")
    assert_error(call("GET", "?status=wrong"), 422, "invalid_request")


def test_다음_단계가_있으면_다음_승인자에게_간다(limits):
    id = request(KIM, steps=("team_lead", "admin"))
    first = approve(id, 15_000).json()
    assert (first["status"], first["approver_role"], first["approved_amount_krw"]) == ("pending", "admin", 15_000)
    assert limit_in("2026-12")[0] == 30_000
    assert_error(approve(id, 15_001, ADMIN), 422, "invalid_request")
    assert approve(id, 15_000, ADMIN).json()["status"] == "approved"
    assert limit_in("2026-12")[0] == 45_000


def test_인사이동하면_새_팀장_차례가_되고_팀장이_없으면_관리자_차례가_된다(limits):
    id = request(KIM)
    try:
        execute("UPDATE users SET organization_id = %s WHERE id = %s", [MARKETING, KIM])
        assert call("GET", user=LEAD).json() == []
        assert call("GET", user=OTHER_LEAD).json()[0]["is_my_turn"]
        execute("UPDATE users SET role = 'member' WHERE id = %s", [OTHER_LEAD])
        assert call("GET", user=ADMIN).json()[0]["is_my_turn"]
        assert approve(id, user=ADMIN).json()["organization_id"] == MARKETING
    finally:
        execute("UPDATE users SET organization_id = %s WHERE id = %s", [DEV, KIM])
        execute("UPDATE users SET role = 'team_lead' WHERE id = %s", [OTHER_LEAD])
    assert call("GET", user=OTHER_LEAD).json()[0]["request_id"] == id  # 끝난 신청은 처리한 조직에 남는다


def test_동시에_승인해도_한_번만_늘어난다(limits):
    with ThreadPoolExecutor(8) as pool:
        for total in range(31_000, 41_000, 1_000):
            id = request(KIM, 1_000)
            saved = sorted(pool.map(lambda _: approve(id, 1_000).status_code, range(4)))
            assert saved == [200, 409, 409, 409]
            assert limit_in("2026-12")[0] == total


def test_표가_잘못된_줄을_거절한다():
    id = request(KIM)
    for sql in (
        "INSERT INTO approval_requests (request_type, user_id, organization_id, reason) VALUES ('budget', 7, 2, '또 신청')",
        "INSERT INTO approval_requests (request_type, user_id, organization_id, reason) VALUES ('budget', 8, 2, ' ')",
        "UPDATE approval_requests SET status = 'approved'",
        "UPDATE budget_requests SET requested_amount_krw = 0",
        "UPDATE budget_requests SET approved_amount_krw = 20001",
        "UPDATE budget_requests SET ends_on = '2026-12-31'",
        "UPDATE approval_steps SET status = 'approved'",
        "UPDATE approval_steps SET status = 'rejected', decided_by = 2, decided_at = now()",
        f"INSERT INTO approval_steps (approval_request_id, step_order, approver_role) VALUES ({id}, 1, 'admin')",
    ):
        with pytest.raises(psycopg.errors.IntegrityError):
            execute(sql)


def test_가짜_신청_자료가_들어간다():
    execute((SQL / "dev/temp_budget_requests.sql").read_text(encoding="utf-8"))
    rows = call("GET", user=ADMIN).json()
    assert len(rows) == 7
    assert users(MARKETING)[PARK]["monthly_limit_krw"] == 30_000
