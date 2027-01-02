import os
import uuid

import pytest
from fastapi.testclient import TestClient

from app.auth import PERMISSIONS, ROLES
from app.db import connect
from app.exports import MAX_ROWS, PAGES
from app.main import app

ADMIN = {"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
admin = TestClient(app, headers=ADMIN)


@pytest.fixture
def log_in():
    with connect() as conn:  # 꺼져 있으면 시험하는 동안만 켠다
        was_on = conn.execute("SELECT is_password_on FROM login_settings").fetchone()
        conn.execute("UPDATE login_settings SET is_password_on = true")
    team = admin.post("/teams", json={"name": f"test-{uuid.uuid4()}"}).json()
    numbers = []

    def log_in(role):
        number = f"test-{uuid.uuid4()}"
        numbers.append(number)
        sent = {"employee_no": number, "name": "시험", "role": "employee"}
        sent |= {"login_id": number[:20], "team_id": team["id"]}
        made = admin.post("/accounts", json=sent).json()
        given = admin.put(
            "/accounts/roles", json={"account_ids": [made["id"]], "role": role}
        )
        assert given.status_code == 200, given.text
        browser = TestClient(app)
        sent = {"login_id": made["login_id"], "password": made["password"]}
        login = browser.post("/auth/login", json={**sent, "app": "console"})
        assert login.status_code == 200, login.text
        return browser, number

    yield log_in
    with connect() as conn:
        conn.execute("UPDATE login_settings SET is_password_on = %s", was_on)
        for table in ("login_accounts", "admin_actions"):
            conn.execute(f"DELETE FROM {table} WHERE employee_no = ANY(%s)", (numbers,))
        conn.execute("DELETE FROM teams WHERE id = %s", (team["id"],))


def actions_of(number):
    actions = admin.get("/admin-actions").json()
    return [a for a in actions if a["employee_no"] == number]


@pytest.mark.parametrize(
    ("sent", "summary"),
    [
        (
            {
                "page": "AI 사용 기록",
                "reason": " 분기 점검 자료 ",
                "file": "hwpx",
                "count": 1234,
                "is_masked": True,
                "conditions": "조회 기간: 2027.01.01 ~ 2027.01.02",
            },
            [
                "분기 점검 자료",
                "한글",
                "1,234건",
                "가림",
                "조회 기간: 2027.01.01 ~ 2027.01.02",
            ],
        ),
        (
            {"page": "작업 기록", "reason": "감사", "file": "csv", "count": 3}
            | {"is_masked": False},
            ["감사", "CSV", "3건", "가리지 않음"],
        ),
        (
            {"page": "보안통계", "reason": "보고", "file": "print", "count": None},
            ["보고", "인쇄"],
        ),
    ],
)
def test_누가_무엇을_내보냈는지_작업_기록에_남는다(log_in, sent, summary):
    browser, number = log_in("admin")
    assert browser.post("/exports", json=sent).status_code == 204
    [action] = actions_of(number)
    assert action["category"] == "내보내기"
    assert action["label"] == "기록 내보내기"
    assert action["target"] == sent["page"]
    assert action["failure"] is None
    for word in summary:
        assert word in action["summary"]
    assert "None" not in str(action["facts"]) + action["summary"]


@pytest.mark.parametrize(
    "role", [role for role in ROLES if role not in ("admin", "employee")]
)
def test_볼_수_있는_화면만_내보낸다(log_in, role):
    browser, _ = log_in(role)
    for page, needed in PAGES.items():
        sent = {"page": page, "reason": "시험", "file": "pdf"}
        response = browser.post("/exports", json=sent)
        assert response.status_code == (204 if needed in ROLES[role] else 403), page


def test_화면마다_필요한_권한이_있다():
    assert set(PAGES.values()) <= set(PERMISSIONS)


@pytest.mark.parametrize(
    "wrong",
    [
        {"page": "없는 화면"},
        {"file": "exe"},
        {"count": MAX_ROWS + 1},
        {"count": -1},
        {"reason": None},
        {"reason": "  "},
        {"reason": "가" * 501},
    ],
)
def test_잘못된_값이나_사유가_없으면_거절한다(wrong):
    sent = {"page": "작업 기록", "reason": "시험", "file": "pdf", "count": 1} | wrong
    assert admin.post("/exports", json=sent).status_code == 422


@pytest.mark.parametrize(
    "path",
    [
        "/requests/search?",
        "/router/logs?",
        "/stats/security/requests?start=2019-03-01&end=2019-03-02&",
    ],
)
def test_내보낼_만큼_한_번에_받는다(path):
    assert admin.get(f"{path}limit={MAX_ROWS}").status_code == 200
    assert admin.get(f"{path}limit={MAX_ROWS + 1}").status_code == 422
