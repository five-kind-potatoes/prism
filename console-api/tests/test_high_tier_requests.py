"""고성능 업무 신청 API 시험. 준비 과정과 돌리는 법은 test_budgets.py와 같다."""

from concurrent.futures import ThreadPoolExecutor
from datetime import date

import pytest

from app import high_tier_requests_api
from tests.test_budget_requests import execute
from tests.test_budgets import (  # noqa: F401  clean과 database는 시험마다 저절로 쓰인다
    ADMIN,
    DEV,
    KIM,
    LEAD,
    LEE,
    MARKETING,
    OTHER_LEAD,
    PARK,
    assert_error,
    clean,
    client,
    database,
    row_count,
    set_default,
    use,
)

REVIEW, OTHER = "코드 리뷰", "직접 설명 쓰기"


@pytest.fixture(autouse=True)
def december(monkeypatch, clean):  # noqa: F811
    monkeypatch.setattr(high_tier_requests_api, "today", lambda: date(2026, 12, 27))
    execute("TRUNCATE work_usages")
    execute("UPDATE models SET is_active = true")


def request(user, work=REVIEW, ends_on="2027-01-31", organization=DEV, custom_work=None):
    """직원이 신청한 것처럼 넣는다. 신청하는 화면(C3-3)은 아직 없다."""
    id = execute(
        """INSERT INTO approval_requests (request_type, user_id, organization_id, reason)
           VALUES ('high_tier', %s, %s, '리뷰가 부족합니다.') RETURNING id""",
        [user, organization],
    )[0][0]
    execute(
        """INSERT INTO high_tier_requests (approval_request_id, work_type_id, custom_work, requested_ends_on)
           SELECT %s, id, %s, %s FROM work_types WHERE name = %s""",
        [id, custom_work, ends_on, work],
    )
    execute("INSERT INTO approval_steps (approval_request_id, step_order, approver_role) VALUES (%s, 1, 'team_lead')", [id])
    return id


def call(method, path="", body=None, user=LEAD):
    headers = {} if user is None else {"X-User-Id": str(user)}
    return client.request(method, f"/api/admin/high-tier-requests{path}", json=body, headers=headers)


def approve(id, ends_on="2027-01-31", user=LEAD, **body):
    return call("POST", f"/{id}/approve", {"ends_on": ends_on} | body, user)


def reject(id, reason="근거가 부족합니다.", user=LEAD):
    return call("POST", f"/{id}/reject", {"reason": reason}, user)


def found(id, user=ADMIN):
    return next(row for row in call("GET", user=user).json() if row["request_id"] == id)


def use_work(month, input_tokens, output_tokens, used, user=KIM, work=REVIEW):
    execute(
        "INSERT INTO work_usages SELECT %s, %s, id, %s, %s, %s FROM work_types WHERE name = %s",
        [month, user, input_tokens, output_tokens, used, work],
    )


def test_목록에_업무와_예상_추가_비용이_나온다():
    set_default(DEV, 50_000)
    use(KIM, DEV, 40_000, "2026-11-01")
    use_work("2026-11-01", 4_000_000, 800_000, 8_000)  # 고성능이면 24,000원
    use_work("2026-10-01", 1_000_000, 0, 1_000)  # 고성능이면 3,000원
    use_work("2026-12-01", 9_000_000, 0, 9_000)  # 이번 달은 아직 끝나지 않아 세지 않는다
    use_work("2026-08-01", 9_000_000, 0, 9_000)  # 석 달보다 앞은 세지 않는다
    id = request(KIM)
    [row] = call("GET").json()
    assert row.pop("created_at")
    assert row == {
        "request_id": id,
        "user_id": KIM,
        "user_name": "김개발",
        "organization_id": DEV,
        "organization_name": "개발팀",
        "work_category": "개발",
        "work_name": REVIEW,
        "requested_ends_on": "2027-01-31",
        "previous_ends_on": None,
        "ends_on": None,
        "reason": "리뷰가 부족합니다.",
        "status": "pending",
        "closed_at": None,
        "approver_role": "team_lead",
        "is_my_turn": True,
        "monthly_limit_krw": 50_000,
        "average_used_krw": 40_000,
        "extra_cost_krw": 9_000,
        "is_high_tier_on": True,
        "steps": [{"approver_role": "team_lead", "status": "pending", "decided_by_name": None, "comment": None, "decided_at": None}],
    }


def test_기록이_없으면_비용을_예상하지_않고_고성능_모델이_여럿이면_비싼_것으로_본다():
    id = request(KIM)
    assert (found(id)["extra_cost_krw"], found(id)["average_used_krw"], found(id)["monthly_limit_krw"]) == (None, None, None)
    use_work("2026-11-01", 1_000_000, 0, 1_000)
    execute("INSERT INTO models VALUES (3, '더 비싼 모델', 'high', true, 5000, 0), (4, '꺼진 모델', 'high', false, 99000, 0)")
    assert found(id)["extra_cost_krw"] == 4_000
    execute("DELETE FROM models WHERE id > 2")


def test_승인하면_끝나는_날이_남고_한도는_그대로다():
    set_default(DEV, 50_000)
    before = row_count()
    id = request(KIM)
    done = approve(id, "2027-01-10", comment="우선 열흘만요.")
    assert done.status_code == 200
    row = done.json()
    assert (row["status"], row["requested_ends_on"], row["ends_on"], row["is_my_turn"]) == ("approved", "2027-01-31", "2027-01-10", False)
    assert row["previous_ends_on"] is None
    assert (row["steps"][0]["decided_by_name"], row["steps"][0]["comment"]) == ("개발팀장", "우선 열흘만요.")
    assert row["monthly_limit_krw"] == 50_000
    assert row_count() == before


def test_쓰는_기간이_남았을_때_같은_업무를_신청하면_연장이다():
    approve(request(KIM), "2027-01-10")
    extension, other_work, other_user = request(KIM, ends_on="2027-02-28"), request(KIM, "번역"), request(LEE)
    assert [found(id)["previous_ends_on"] for id in (extension, other_work, other_user)] == ["2027-01-10", None, None]
    refused = approve(extension, "2027-01-10")
    assert_error(refused, 422, "invalid_request")
    assert "1월 10일" in refused.json()["error"]["message"]
    assert approve(extension, "2027-02-28").json()["previous_ends_on"] == "2027-01-10"


def test_기간이_끝난_뒤에_신청하면_연장이_아니다(monkeypatch):
    approve(request(KIM), "2027-01-10")
    id = request(KIM, ends_on="2027-03-31")
    monkeypatch.setattr(high_tier_requests_api, "today", lambda: date(2027, 1, 10))
    assert found(id)["previous_ends_on"] == "2027-01-10"  # 마지막 날까지는 쓰고 있다
    monkeypatch.setattr(high_tier_requests_api, "today", lambda: date(2027, 1, 11))
    assert found(id)["previous_ends_on"] is None


def test_기타_업무는_직원이_쓴_설명으로_구분한다():
    use_work("2026-11-01", 1_000_000, 0, 1_000, work=OTHER)  # 어떤 기타 업무에 썼는지 모른다
    approve(request(KIM, OTHER, custom_work="발표 대본"))
    same, different = request(KIM, OTHER, custom_work="발표 대본"), request(KIM, OTHER, custom_work="회의 준비")
    assert (found(same)["work_category"], found(same)["work_name"], found(same)["previous_ends_on"]) == ("기타", "발표 대본", "2027-01-31")
    assert found(same)["extra_cost_krw"] is None
    assert (found(different)["work_name"], found(different)["previous_ends_on"]) == ("회의 준비", None)


@pytest.mark.parametrize("ends_on", ["2026-12-26", "2027-12-28", "2027-02-30", "", None])
def test_끝나는_날이_지났거나_너무_멀거나_없는_날이면_승인하지_않는다(ends_on):
    id = request(KIM)
    assert_error(approve(id, ends_on), 422, "invalid_request")
    assert found(id)["status"] == "pending"


def test_오늘과_1년_뒤는_고를_수_있다():
    assert approve(request(KIM), "2026-12-27").status_code == 200
    assert approve(request(LEE), "2027-12-27").status_code == 200


def test_고성능_모델이_모두_꺼져_있으면_승인할_수_없지만_반려는_된다():
    id = request(KIM)
    execute("UPDATE models SET is_active = false WHERE tier = 'high'")
    assert found(id)["is_high_tier_on"] is False
    assert_error(approve(id), 409, "no_high_tier_model")
    assert found(id)["status"] == "pending"
    assert reject(id).json()["status"] == "rejected"


def test_반려하려면_사유가_있어야_한다():
    id = request(KIM)
    assert_error(reject(id, "  "), 422, "invalid_request")
    row = reject(id, "더 자세히 적어 주세요.").json()
    assert (row["status"], row["ends_on"], row["steps"][0]["comment"]) == ("rejected", None, "더 자세히 적어 주세요.")


def test_본인과_다른_팀의_신청은_처리할_수_없고_팀장의_신청은_관리자가_처리한다():
    kim, lead, park = request(KIM), request(LEAD), request(PARK, organization=MARKETING)
    assert_error(approve(lead), 403, "permission_denied")
    assert_error(approve(kim, user=ADMIN), 403, "permission_denied")
    assert_error(approve(kim, user=OTHER_LEAD), 404, "not_found")
    assert_error(call("GET", user=KIM), 403, "permission_denied")
    assert_error(call("GET", user=None), 401, "login_required")
    assert_error(call("GET", f"?organization_id={MARKETING}"), 404, "not_found")
    assert [row["request_id"] for row in call("GET").json()] == [kim, lead]
    assert [row["request_id"] for row in call("GET", "?status=pending", user=ADMIN).json()] == [lead, park, kim]
    assert approve(lead, user=ADMIN).status_code == 200


def test_이미_처리한_신청은_다시_처리하지_않는다():
    id = request(KIM)
    with ThreadPoolExecutor(2) as pool:
        codes = sorted(response.status_code for response in pool.map(lambda _: approve(id), range(2)))
    assert codes == [200, 409]
    assert_error(reject(id), 409, "already_closed")


def test_증액_신청과_섞이지_않는다():
    id = request(KIM)
    assert client.get("/api/admin/budget-requests", headers={"X-User-Id": str(ADMIN)}).json() == []
    response = client.post(f"/api/admin/budget-requests/{id}/reject", json={"reason": "확인"}, headers={"X-User-Id": str(LEAD)})
    assert_error(response, 404, "not_found")
