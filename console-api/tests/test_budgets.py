"""예산 한도 API 시험.

docker compose up으로 DB를 켠 뒤 console-api 폴더에서 python -m pytest로 돌린다.
prism_test라는 시험용 DB를 새로 만들어 쓰므로 prism DB의 자료는 건드리지 않는다.
"""

import os
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path

import psycopg
import pytest
from fastapi.testclient import TestClient

from app import budget_store, budgets_api
from app.main import app

SERVER = os.environ.get("TEST_DATABASE_SERVER", "postgresql://prism:local-only@127.0.0.1:5432")
SQL = Path(__file__).parents[2] / "db"
ADMIN, LEAD, OTHER_LEAD, KIM, LEE, PARK = 1, 2, 3, 7, 8, 9
HQ, DEV, MARKETING = 1, 2, 3
client = TestClient(app)


@pytest.fixture(scope="session", autouse=True)
def database():
    with psycopg.connect(f"{SERVER}/prism", autocommit=True) as conn:
        conn.execute("DROP DATABASE IF EXISTS prism_test WITH (FORCE)")
        conn.execute("CREATE DATABASE prism_test")
    with psycopg.connect(f"{SERVER}/prism_test") as conn:
        for file in (
            "dev/temp_organizations_users.sql",
            "migrations/create_budgets.sql",
            "migrations/create_monthly_usages.sql",
            "migrations/create_budget_requests.sql",
            "migrations/create_high_tier_requests.sql",
            "dev/temp_models_work_usages.sql",
        ):
            conn.execute((SQL / file).read_text(encoding="utf-8"))


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    """시험마다 빈 한도 표에서 시작하고, 오늘을 2026년 12월로 고정한다."""
    monkeypatch.setenv("DATABASE_URL", f"{SERVER}/prism_test")
    monkeypatch.setenv("FAKE_LOGIN", "1")
    monkeypatch.setattr(budgets_api, "this_month", lambda: date(2026, 12, 1))
    with psycopg.connect(f"{SERVER}/prism_test") as conn:
        conn.execute("TRUNCATE budgets, monthly_usages, approval_requests, budget_requests, high_tier_requests, approval_steps")


def call(method, path, body=None, user=ADMIN):
    headers = {} if user is None else {"X-User-Id": str(user)}
    return client.request(method, f"/api/admin/budgets{path}", json=body, headers=headers)


def set_org(id, amount, month="2026-12", **options):
    body = {"monthly_limit_krw": amount, "start_month": month}
    return call("PUT", f"/organizations/{id}", body | {k: v for k, v in options.items() if k != "user"}, options.get("user", ADMIN))


def set_default(id, amount, user=ADMIN, **body):
    return call("PUT", f"/organizations/{id}/member-default", {"monthly_limit_krw": amount} | body, user)


def set_user(id, amount, user=ADMIN, **body):
    return call("PUT", f"/users/{id}", {"monthly_limit_krw": amount} | body, user)


def orgs(month="2026-12"):
    return {o["organization_id"]: o for o in call("GET", f"/organizations?month={month}").json()}


def users(organization=DEV, user=ADMIN):
    return {u["user_id"]: u for u in call("GET", f"/users?organization_id={organization}", user=user).json()["users"]}


def assert_error(response, status, code):
    assert (response.status_code, response.json()["error"]["code"]) == (status, code)
    assert response.json()["error"]["message"]


def use(user, organization, amount, month="2026-12-01"):
    """게이트웨이가 쓴 금액을 더한 것처럼 넣는다."""
    with psycopg.connect(f"{SERVER}/prism_test") as conn:
        conn.execute("INSERT INTO monthly_usages VALUES (%s, %s, %s, %s)", [month, organization, user, amount])


def row_count():
    with psycopg.connect(f"{SERVER}/prism_test") as conn:
        return conn.execute("SELECT count(*) FROM budgets").fetchone()[0]


def test_조직_한도를_정하면_목록에_나눠_준_금액까지_나온다():
    assert orgs()[HQ]["monthly_limit_krw"] is None
    assert orgs()[HQ]["unallocated_krw"] is None
    assert set_org(HQ, 1_000_000).status_code == 200
    changed = set_org(DEV, 800_000)
    assert changed.status_code == 200
    assert changed.json() == {
        "organization_id": DEV,
        "parent_id": HQ,
        "name": "개발팀",
        "monthly_limit_krw": 800_000,
        "start_month": "2026-12",
        "used_krw": 0,
        "usage_percent": 0,
        "limit_step": 0,
        "allocated_krw": 0,
        "unallocated_krw": 800_000,
        "scheduled": [],
    }
    assert (orgs()[HQ]["allocated_krw"], orgs()[HQ]["unallocated_krw"]) == (800_000, 200_000)


def test_예약한_한도는_그_달부터_적용되고_같은_달은_나중_값을_쓴다():
    set_org(DEV, 500_000)
    set_org(DEV, 700_000, "2027-01")
    changed = set_org(DEV, 600_000, "2027-01").json()
    assert changed["monthly_limit_krw"] == 500_000
    assert changed["scheduled"] == [{"start_month": "2027-01", "monthly_limit_krw": 600_000}]
    assert orgs("2027-01")[DEV]["monthly_limit_krw"] == 600_000
    assert orgs("2027-05")[DEV]["start_month"] == "2027-01"


def test_하위_조직_합이_상위_한도를_넘으면_저장하지_않는다():
    set_org(HQ, 1_000_000)
    set_org(DEV, 800_000)
    refused = set_org(MARKETING, 300_000)
    assert_error(refused, 409, "parent_limit_exceeded")
    assert "100,000원" in refused.json()["error"]["message"]
    assert_error(set_org(HQ, 700_000), 409, "parent_limit_exceeded")  # 상위를 낮출 때도 본다
    assert row_count() == 2
    assert set_org(MARKETING, 200_000).status_code == 200  # 딱 맞으면 된다


def test_이번_달은_괜찮아도_예약된_달에_넘으면_저장하지_않는다():
    set_org(HQ, 1_000_000)
    set_org(HQ, 500_000, "2027-01")
    refused = set_org(DEV, 600_000)
    assert_error(refused, 409, "parent_limit_exceeded")
    assert "2027년 1월" in refused.json()["error"]["message"]
    assert set_org(DEV, 500_000).status_code == 200


def test_개인_한도가_없으면_기본_한도를_쓰고_지우면_되돌아간다():
    assert (users()[KIM]["monthly_limit_krw"], users()[KIM]["source"]) == (None, None)
    assert set_default(DEV, 30_000).json()["member_default_krw"] == 30_000
    assert set_user(KIM, 50_000).json()["source"] == "user"
    assert {id: (u["monthly_limit_krw"], u["source"]) for id, u in users().items()} == {
        LEAD: (30_000, "member_default"),
        KIM: (50_000, "user"),
        LEE: (30_000, "member_default"),
    }
    assert users(MARKETING)[PARK]["source"] is None
    for _ in range(2):  # 이미 지운 한도를 또 지워도 괜찮다
        reset = call("DELETE", f"/users/{KIM}")
        assert reset.status_code == 200
        assert (reset.json()["monthly_limit_krw"], reset.json()["source"]) == (30_000, "member_default")
    assert row_count() == 3


def test_개인_한도_합과_기본_한도는_조직_한도를_넘을_수_없다():
    set_org(DEV, 100_000)
    assert_error(set_default(DEV, 100_001), 409, "organization_limit_exceeded")
    assert set_user(KIM, 60_000).status_code == 200
    assert_error(set_user(LEE, 40_001), 409, "organization_limit_exceeded")
    assert set_user(LEE, 40_000).status_code == 200
    assert_error(set_org(DEV, 90_000), 409, "organization_limit_exceeded")
    assert set_org(MARKETING, 10_000).status_code == 200  # 다른 팀은 상관없다
    assert set_user(PARK, 10_000).status_code == 200


def test_이미_쓴_금액보다_낮추면_한_번_더_묻는다():
    use(ADMIN, HQ, 1_000)
    use(KIM, DEV, "41000.7500")
    use(LEE, DEV, 41_000)
    use(KIM, DEV, 999_999, "2026-11-01")  # 지난달 금액은 세지 않는다
    set_org(HQ, 100_000)
    assert (orgs()[HQ]["used_krw"], orgs()[HQ]["usage_percent"], orgs()[HQ]["limit_step"]) == (83_001, 83, 80)  # 원 아래는 올린다

    assert_error(set_org(DEV, 80_000), 409, "confirmation_required")
    assert orgs()[DEV]["monthly_limit_krw"] is None
    assert set_org(DEV, 80_000, is_confirmed=True).json()["limit_step"] == 100
    assert set_org(DEV, 70_000, "2027-01").status_code == 200  # 다음 달에는 아직 쓴 금액이 없다

    assert_error(set_default(DEV, 40_000), 409, "confirmation_required")
    assert set_default(DEV, 40_000, is_confirmed=True).status_code == 200
    assert set_user(KIM, 45_000).json()["limit_step"] == 90
    assert_error(call("DELETE", f"/users/{KIM}"), 409, "confirmation_required")
    assert users()[KIM]["source"] == "user"
    assert call("DELETE", f"/users/{KIM}?is_confirmed=true").json()["source"] == "member_default"
    assert call("DELETE", f"/users/{KIM}").status_code == 200  # 바뀌는 것이 없으면 묻지 않는다
    assert set_user(KIM, 40_500).status_code == 200  # 쓴 금액보다 적어도 올릴 때는 묻지 않는다
    assert_error(set_user(KIM, 40_400), 409, "confirmation_required")


def test_소수점까지_비교해서_묻는다():
    use(KIM, DEV, "41000.7500")
    assert_error(set_user(KIM, 41_000), 409, "confirmation_required")
    assert set_user(KIM, 41_001).status_code == 200


@pytest.fixture
def teams():
    """본사 → A본부(4) → B팀(5), C팀(6). 직원 10은 B팀, 11은 C팀이다."""
    with psycopg.connect(f"{SERVER}/prism_test") as conn:
        conn.execute("INSERT INTO organizations VALUES (4, 1, 'A본부'), (5, 4, 'B팀'), (6, 4, 'C팀')")
        conn.execute("INSERT INTO users VALUES (10, 5, '비직원', 'member'), (11, 6, '씨직원', 'member')")
    yield 4, 5, 6
    with psycopg.connect(f"{SERVER}/prism_test") as conn:
        conn.execute("TRUNCATE budgets, monthly_usages")
        conn.execute("DELETE FROM users WHERE id IN (10, 11)")
        conn.execute("DELETE FROM organizations WHERE id IN (5, 6)")
        conn.execute("DELETE FROM organizations WHERE id = 4")


def test_가운데_조직에_한도가_없으면_그_위_조직과_비교한다(teams):
    a, b, c = teams
    set_org(HQ, 1_000_000)
    refused = set_org(b, 5_000_000)
    assert_error(refused, 409, "parent_limit_exceeded")
    assert "본사 한도보다 4,000,000원" in refused.json()["error"]["message"]
    assert set_org(b, 600_000).status_code == 200
    assert_error(set_org(c, 400_001), 409, "parent_limit_exceeded")  # 옆 팀과 더해서 본다
    assert_error(set_org(DEV, 400_001), 409, "parent_limit_exceeded")
    assert (orgs()[HQ]["allocated_krw"], orgs()[HQ]["unallocated_krw"]) == (600_000, 400_000)

    assert_error(set_org(a, 500_000), 409, "parent_limit_exceeded")  # 이미 B팀에 준 금액보다 적다
    assert set_org(a, 900_000).status_code == 200
    assert orgs()[HQ]["allocated_krw"] == 900_000  # 이제 B팀은 A본부 안에서 센다
    assert set_org(c, 300_000).status_code == 200
    assert_error(set_org(c, 300_001), 409, "parent_limit_exceeded")


def test_팀에_한도가_없으면_개인과_기본_한도도_위_조직과_비교한다(teams):
    a, b, c = teams
    set_org(HQ, 100_000)
    assert_error(set_default(b, 100_001), 409, "organization_limit_exceeded")
    assert_error(set_user(10, 100_001), 409, "organization_limit_exceeded")
    assert set_user(10, 60_000).status_code == 200
    assert_error(set_user(11, 40_001), 409, "organization_limit_exceeded")
    assert set_user(11, 40_000).status_code == 200


def test_다른_팀의_한도를_동시에_정해도_먼_상위_한도를_넘지_않는다(teams):
    a, b, c = teams
    set_org(HQ, 100_000)
    with ThreadPoolExecutor(2) as pool:
        for i in range(10):
            month = f"{2027 + i}-01"
            saved = pool.map(lambda id: set_org(id, 60_000, month).status_code, (b, c))
            assert sorted(saved) == [200, 409]
            for id in (b, c):
                set_org(id, 1, f"{2027 + i}-02")


def test_이미_합이_넘은_팀에서도_넘은_금액을_줄일_수_있다():
    set_org(HQ, 200_000)
    set_org(DEV, 100_000)
    set_org(MARKETING, 90_000)
    set_user(KIM, 60_000)
    set_user(LEE, 40_000)
    set_user(PARK, 50_000)
    with psycopg.connect(f"{SERVER}/prism_test") as conn:  # 인사이동으로 개인 한도의 합이 150,000원이 됐다
        conn.execute("UPDATE users SET organization_id = %s WHERE id = %s", [DEV, PARK])
    try:
        assert_error(set_user(KIM, 60_001), 409, "organization_limit_exceeded")
        assert set_user(KIM, 55_000).status_code == 200
        assert set_default(DEV, 1_000).status_code == 200
        assert set_org(DEV, 110_000).status_code == 200
        assert_error(set_org(DEV, 105_000), 409, "organization_limit_exceeded")
        assert call("DELETE", f"/users/{PARK}").status_code == 200
    finally:
        with psycopg.connect(f"{SERVER}/prism_test") as conn:
            conn.execute("UPDATE users SET organization_id = %s WHERE id = %s", [MARKETING, PARK])


def test_인사이동한_직원의_금액은_옛_조직에_남고_개인_한도에는_모두_더한다():
    use(KIM, MARKETING, 30_000)
    use(KIM, DEV, 10_000)
    assert (orgs()[MARKETING]["used_krw"], orgs()[DEV]["used_krw"], orgs()[HQ]["used_krw"]) == (30_000, 10_000, 40_000)
    assert users()[KIM]["used_krw"] == 40_000


def test_로그인과_역할을_확인한다(monkeypatch):
    for user in (None, 99):
        assert_error(call("GET", "/organizations", user=user), 401, "login_required")
    for user in (LEAD, KIM):
        assert_error(call("GET", "/organizations", user=user), 403, "permission_denied")
        assert_error(set_org(DEV, 1, user=user), 403, "permission_denied")
        assert_error(set_default(DEV, 1, user), 403, "permission_denied")
    assert_error(call("GET", f"/users?organization_id={DEV}", user=KIM), 403, "permission_denied")
    assert_error(set_user(LEE, 1, KIM), 403, "permission_denied")
    monkeypatch.delenv("FAKE_LOGIN")  # 임시 로그인을 켜지 않은 서버에서는 아무도 못 들어온다
    assert_error(call("GET", "/organizations"), 401, "login_required")


def test_팀장은_자기_팀의_다른_직원만_바꾼다():
    assert set(users(DEV, LEAD)) == {LEAD, KIM, LEE}
    assert set_user(KIM, 50_000, LEAD).status_code == 200
    assert call("DELETE", f"/users/{KIM}", user=LEAD).status_code == 200
    assert_error(set_user(LEAD, 50_000, LEAD), 403, "permission_denied")
    assert_error(call("DELETE", f"/users/{LEAD}", user=LEAD), 403, "permission_denied")
    assert_error(set_user(KIM, 50_000, OTHER_LEAD), 404, "not_found")
    assert_error(call("GET", f"/users?organization_id={DEV}", user=OTHER_LEAD), 404, "not_found")


def test_없는_대상과_잘못된_입력은_거절한다():
    assert_error(set_org(99, 1), 404, "not_found")
    assert_error(set_default(99, 1), 404, "not_found")
    assert_error(set_user(99, 1), 404, "not_found")
    assert_error(call("GET", "/users?organization_id=99"), 404, "not_found")
    for amount in (0, -1, 1.5, "1000", None, True, 10_000_000_000):
        assert_error(set_org(DEV, amount), 422, "invalid_request")
        assert_error(set_user(KIM, amount), 422, "invalid_request")
    for month in ("2026-11", "2026-13", "2026-1", "20２6-12", "12월", None):
        assert_error(set_org(DEV, 1, month), 422, "invalid_request")
    assert_error(set_org(DEV, 1, wrong_name=1), 422, "invalid_request")
    for month in ("abc", "2026-11"):
        assert_error(call("GET", f"/organizations?month={month}"), 422, "invalid_request")
        assert_error(call("GET", f"/users?organization_id={DEV}&month={month}"), 422, "invalid_request")
    assert row_count() == 0


def test_동시에_저장해도_합이_한도를_넘지_않는다():
    set_org(HQ, 100_000)
    set_org(DEV, 100_000)
    with ThreadPoolExecutor(8) as pool:
        for _ in range(20):  # 잠금이 없으면 거의 매번 둘 다 저장된다
            saved = pool.map(lambda id: set_user(id, 60_000).status_code, (KIM, LEE))
            assert sorted(saved) == [200, 409]
            for id in (KIM, LEE):
                call("DELETE", f"/users/{id}")
        # 상위와 하위를 섞어 동시에 바꿔도 서로 기다리며 멈추지 않는다.
        mixed = list(pool.map(lambda i: set_org((HQ, DEV, MARKETING)[i % 3], 100_000).status_code, range(12)))
    assert set(mixed) <= {200, 409}
    assert orgs()[HQ]["unallocated_krw"] >= 0


def test_DB_연결이_끊겨도_바로_다시_연결한다():
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(lambda _: orgs(), range(24)))
    with psycopg.connect(f"{SERVER}/prism") as conn:
        conn.execute("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'prism_test'")
    start = time.monotonic()
    assert call("GET", "/organizations").status_code == 200
    assert time.monotonic() - start < 2


def test_DB를_쓸_수_없으면_503으로_답한다(monkeypatch):
    def fail():
        raise psycopg.OperationalError("DB가 꺼졌다")

    monkeypatch.setattr(budget_store, "connect", fail)
    assert_error(call("GET", "/organizations"), 503, "database_unavailable")


@pytest.mark.parametrize(
    "values",
    [
        "('organization', 2, NULL, NULL, '2026-12-01', 1)",
        "('member_default', 2, NULL, NULL, '2026-12-01', 1)",
        "('organization', 2, NULL, 0, '2026-12-01', 1)",
        "('user', NULL, 7, -1, '2026-12-01', 1)",
        "('user', NULL, 7, 1000.5, '2026-12-01', 1)",
        "('user', NULL, 7, 'NaN', '2026-12-01', 1)",
        "('user', NULL, 7, 1, 'infinity', 1)",
        "('organization', NULL, 7, 1, '2026-12-01', 1)",
        "('user', 2, 7, 1, '2026-12-01', 1)",
        "('other', 2, NULL, 1, '2026-12-01', 1)",
        "('organization', 2, NULL, 1, '2026-12-02', 1)",
        "('organization', 99, NULL, 1, '2026-12-01', 1)",
    ],
)
def test_표가_잘못된_줄을_거절한다(values):
    columns = "budget_type, organization_id, user_id, monthly_limit_krw, start_month, created_by"
    with pytest.raises(psycopg.errors.IntegrityError), psycopg.connect(f"{SERVER}/prism_test") as conn:
        conn.execute(f"INSERT INTO budgets ({columns}) VALUES {values}")
