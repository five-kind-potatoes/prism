"""구글과 마이크로소프트 로그인을 가짜 로그인 서버와 실제 DB로 테스트한다."""

import pytest
from fastapi.testclient import TestClient
from psycopg.rows import dict_row
from test_company_login import (
    come_back,
    go,
    log_in_admin,
    make,
    result,
    root,
)
from test_company_login import company as company  # noqa: PLC0414 pytest가 이름으로 찾는다

from app import social_login
from app.db import connect
from app.main import app

TENANT = "11111111-2222-3333-4444-555555555555"
OTHER_TENANT = "99999999-2222-3333-4444-555555555555"
GOOGLE = {"company": "company.example"}
MICROSOFT = {"company": TENANT}


@pytest.fixture
def server(company):
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        before = cur.execute("SELECT * FROM social_logins").fetchall()
        cur.execute("DELETE FROM social_logins")
        cur.execute("INSERT INTO social_logins VALUES ('google'), ('microsoft')")
    yield company
    with connect() as conn:
        conn.execute("DELETE FROM social_logins")
        for row in before:
            marks = ", ".join(["%s"] * len(row))
            conn.execute(
                f"INSERT INTO social_logins ({', '.join(row)}) VALUES ({marks})",
                list(row.values()),
            )


def link(server, provider, **change):
    """연결 정보를 저장하고, 가짜 서버가 그 회사인 것처럼 답하게 한다."""
    body = {"client_id": "prism", "client_secret": "s"}
    body |= GOOGLE if provider == "google" else MICROSOFT
    body |= change
    response = root.put(f"/login-settings/socials/{provider}", json=body)
    assert response.status_code == 200, response.text
    issuer = social_login.issuer_of(provider, body["company"])
    server.server["issuer"] = server.changes["iss"] = issuer
    return response.json()["socials"][provider]


def turn_on(provider):
    with connect() as conn:
        conn.execute(
            "UPDATE social_logins SET tested_at = now() WHERE provider = %s",
            (provider,),
        )
    url = f"/login-settings/socials/{provider}/switch"
    assert root.put(url, json={"is_on": True}).status_code == 200


def log_in(server, provider, person, to="chat"):
    """로그인하고 오류를 돌려준다. 성공하면 None이다."""
    browser = TestClient(app, follow_redirects=False)
    response = browser.get(f"/auth/company/start?app={to}&provider={provider}")
    go(browser, server, response.headers["Location"])
    server.person = person
    return result(come_back(browser, server, to))


def google(email="a@company.example", **change):
    return {
        "sub": "g-1",
        "email": email,
        "email_verified": True,
        "hd": "company.example",
    } | change


def microsoft(email="a@company.example", **change):
    return {"sub": "m-1", "oid": "o-1", "tid": TENANT, "email": email} | change


def test_구글_회사_계정만_들어온다(server):
    make(email="a@company.example")
    make(email="a@gmail.com")
    link(server, "google")
    turn_on("google")
    assert log_in(server, "google", google()) is None
    assert server.query["hd"] == "company.example"
    assert server.query["prompt"] == "select_account"
    assert server.query["redirect_uri"].endswith("/api/client/company/callback")
    for stranger in (
        google(hd="other.example"),
        google(hd=None),
        google("a@gmail.com", hd=None),
        google(hd=None, email=None),
    ):
        assert log_in(server, "google", stranger) == "not_company"
    # 회사 계정이어도 직원으로 등록하지 않았거나 이메일을 확인하지 않았으면 막는다
    other = google("nobody@company.example", sub="g-2")
    assert log_in(server, "google", other) == "unknown"
    for verified in (False, None):
        person = google(sub="g-3", email_verified=verified)
        assert log_in(server, "google", person) == "unknown"
    # 이메일을 물려받은 사람은 이전 직원의 계정으로 들어오지 못한다
    assert log_in(server, "google", google(sub="g-4")) == "other_account"


def test_개인_Gmail은_켤_때만_받고_등록한_직원만_들어온다(server):
    make(email="a@gmail.com")
    make(email="a@partner.example")
    link(server, "google", company="", is_personal_allowed=True)
    turn_on("google")
    assert log_in(server, "google", google("a@gmail.com", hd=None)) is None
    assert "hd" not in server.query
    person = google("b@gmail.com", hd=None, sub="g-2")
    assert log_in(server, "google", person) == "unknown"
    # 다른 회사 계정과, 주인이 바뀌었을 수 있는 일반 이메일은 받지 않는다
    for hd in ("partner.example", None):
        person = google("a@partner.example", hd=hd, sub="g-3")
        assert log_in(server, "google", person) == "not_company"


def test_마이크로소프트는_우리_테넌트의_직원만_들어온다(server):
    account = make(email="a@company.example")
    link(server, "microsoft")
    turn_on("microsoft")
    for stranger in (
        microsoft(tid=OTHER_TENANT),
        microsoft(tid=None),
        microsoft(oid=None),
        # 손님의 이메일은 그 사람의 회사가 마음대로 적을 수 있다
        microsoft(idp=f"https://sts.windows.net/{OTHER_TENANT}/"),
        microsoft(idp="live.com"),
        microsoft(acct=1),
    ):
        assert log_in(server, "microsoft", stranger) == "not_company"
    assert log_in(server, "microsoft", microsoft(xms_edov=False)) == "unknown"
    # 메일함이 없으면 로그인 아이디로 찾는다
    person = microsoft(None, preferred_username="A@company.example")
    assert log_in(server, "microsoft", person) is None
    with connect() as conn:
        row = conn.execute(
            "SELECT issuer, subject FROM company_logins WHERE account_id = %s",
            (account["id"],),
        ).fetchone()
    assert row == (f"https://login.microsoftonline.com/{TENANT}/v2.0", "o-1")
    # 클라이언트 ID를 바꿔 sub가 달라져도 같은 직원이다
    assert log_in(server, "microsoft", microsoft("new@x.example", sub="m-9")) is None


def test_세_로그인을_함께_켜고_한_직원이_모두_쓸_수_있다(server):
    make(email="a@company.example")
    link(server, "google")
    turn_on("google")
    assert log_in(server, "google", google()) is None
    link(server, "microsoft")
    turn_on("microsoft")
    assert log_in(server, "microsoft", microsoft()) is None
    assert TestClient(app).get("/auth/methods").json() == {
        "password": False,
        "company": False,
        "google": True,
        "microsoft": True,
    }
    # 하나를 꺼도 나머지는 그대로다
    url = "/login-settings/socials/google/switch"
    assert root.put(url, json={"is_on": False}).status_code == 200
    browser = TestClient(app, follow_redirects=False)
    assert result(browser.get("/auth/company/start?app=chat&provider=google")) == "off"
    assert log_in(server, "microsoft", microsoft()) is None


def test_연결_시험을_통과해야_켤_수_있다(server):
    admin = log_in_admin()
    make(email="a@company.example")
    url = "/login-settings/socials/google"
    assert admin.post(f"{url}/test").status_code == 502  # 연결 정보 없음
    link(server, "google")
    assert admin.put(f"{url}/switch", json={"is_on": True}).status_code == 409

    def test(person):
        server.person = person
        go(admin, server, admin.post(f"{url}/test").json()["url"])
        where = come_back(admin, server, "console").headers["Location"]
        assert where.endswith("&login_from=google")
        return where.split("login_test=")[1].split("&")[0]

    assert test(google(hd="other.example")) == "not_company"
    assert test(google(email_verified=False)) == "no_value"
    assert test(google()) == "passed"
    saved = admin.get("/login-settings").json()["socials"]["google"]
    assert saved["tested_at"] and saved["test_name"] == "시험"
    assert admin.put(f"{url}/switch", json={"is_on": True}).status_code == 200
    # 연결 정보를 바꾸면 꺼지고, 비밀 값은 보내지 않으면 그대로 둔다
    body = {"client_id": "prism-2", "company": "@Company.example"}
    after = admin.put(url, json=body).json()["socials"]["google"]
    assert (after["is_on"], after["tested_at"]) == (False, None)
    assert after["has_secret"] and after["company"] == "company.example"


@pytest.mark.parametrize(
    ("provider", "change"),
    [
        ("google", {"company": ""}),
        ("google", {"company": "gmail.com"}),
        ("google", {"company": "https://company.example"}),
        ("google", {"client_secret": ""}),
        ("microsoft", {"company": ""}),
        ("microsoft", {"company": "common"}),
        ("microsoft", {"company": f"{TENANT}/../common"}),
        ("microsoft", {"company": social_login.PERSONAL_TENANT}),
        ("microsoft", {"is_personal_allowed": True}),
    ],
)
def test_잘못된_연결_정보는_받지_않는다(server, provider, change):
    body = {"client_id": "prism", "client_secret": "s"}
    body |= GOOGLE if provider == "google" else MICROSOFT
    url = f"/login-settings/socials/{provider}"
    assert root.put(url, json=body | change).status_code == 422


def test_비밀_값을_숨기고_무엇을_바꿨는지_기록한다(server):
    admin = log_in_admin()
    body = {"client_id": "prism", "client_secret": "my-secret"} | GOOGLE
    response = admin.put("/login-settings/socials/google", json=body)
    assert "my-secret" not in response.text
    action = root.get("/admin-actions?limit=1").json()[0]
    assert "my-secret" not in str(action)
    assert "구글" in str(action) and "company.example" in str(action)
