"""회사 로그인(OIDC)을 가짜 회사 서버와 실제 DB로 테스트한다. 설정은 끝날 때 되돌린다."""

import base64
import hashlib
import json
import os
import time
import uuid
from urllib.parse import parse_qs, unquote, urlsplit

import httpx2
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from psycopg.rows import dict_row

from app import company_login, crypto, oidc
from app.auth import COOKIES
from app.db import connect
from app.main import app

root = TestClient(app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"})
ISSUER = "https://company.example"
KEY, OTHER_KEY = (rsa.generate_private_key(65537, 2048) for _ in range(2))


class Company:
    """가짜 회사 로그인 서버. 토큰을 일부러 틀리게 만들 수 있다."""

    def __init__(self):
        self.person = {"sub": "s-1", "email": "a@company.example"}
        self.changes = {}  # 토큰에서 바꿀 값
        self.key, self.kid, self.algorithm = KEY, "k1", "RS256"
        self.server = {
            "issuer": ISSUER,
            "authorization_endpoint": f"{ISSUER}/authorize",
            "token_endpoint": f"{ISSUER}/token",
            "jwks_uri": f"{ISSUER}/jwks",
        }
        self.query = {}
        self.form = None
        self.auth = None
        self.userinfo = {}

    def request(self, method, url, data=None, headers=None, **_):
        path = urlsplit(url).path
        if path.endswith("/.well-known/openid-configuration"):
            return httpx2.Response(200, json=self.server)
        if path == "/jwks":
            key = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(KEY.public_key()))
            return httpx2.Response(200, json={"keys": [key | {"kid": "k1"}]})
        if path == "/userinfo":
            return httpx2.Response(200, json=self.userinfo)
        assert (method, path) == ("POST", "/token")
        self.form, self.auth = data, headers.get("Authorization")
        digest = hashlib.sha256(data["code_verifier"].encode()).digest()
        challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
        if data["code"] != "good" or challenge != self.query["code_challenge"]:
            return httpx2.Response(400, json={"error": "invalid_grant"})
        now = int(time.time())
        claims = {
            "iss": ISSUER,
            "aud": "prism",
            "iat": now,
            "exp": now + 60,
            "nonce": self.query["nonce"],
            **self.person,
            **self.changes,
        }
        claims = {name: value for name, value in claims.items() if value is not None}
        key = {"none": None, "HS256": "x" * 32}.get(self.algorithm, self.key)
        token = jwt.encode(claims, key, self.algorithm, headers={"kid": self.kid})
        return httpx2.Response(200, json={"id_token": token, "access_token": "t"})


@pytest.fixture
def company(monkeypatch):
    found = Company()
    monkeypatch.setattr(oidc.httpx2, "request", found.request)
    monkeypatch.setattr(
        crypto, "box", crypto.load_box(base64.b64encode(b"k" * 32).decode())
    )
    with connect() as conn, conn.cursor(row_factory=dict_row) as cur:
        before = cur.execute("SELECT * FROM login_settings").fetchone()
        # 직원 비밀번호를 끄면 개발자가 넣어 둔 직원의 비밀번호까지 지워진다
        passwords = conn.execute("SELECT * FROM login_passwords").fetchall()
        cur.execute("DELETE FROM login_settings")
        cur.execute("INSERT INTO login_settings DEFAULT VALUES")
    yield found
    with connect() as conn:
        conn.execute("DELETE FROM login_settings")
        names = ", ".join(before)
        marks = ", ".join(["%s"] * len(before))
        conn.execute(
            f"INSERT INTO login_settings ({names}) VALUES ({marks})",
            list(before.values()),
        )
        conn.cursor().executemany(
            "INSERT INTO login_passwords VALUES (%s, %s, %s) ON CONFLICT DO NOTHING",
            passwords,
        )
        conn.execute("DELETE FROM login_accounts WHERE employee_no LIKE 'test-%'")
        conn.execute("DELETE FROM admin_actions WHERE employee_no LIKE 'test-%'")


def make(role="employee", email=None):
    response = root.post(
        "/accounts",
        json={
            "employee_no": f"test-{uuid.uuid4()}",
            "name": "시험",
            "role": role,
            "email": email,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()


def connect_company(**change):
    body = {"issuer": ISSUER, "client_id": "prism", "client_secret": "비밀 값/+"}
    response = root.put("/login-settings/connection", json=body | change)
    assert response.status_code == 200, response.text
    return response.json()


def turn_on(password=True):
    """시험을 통과한 것으로 적고 켠다."""
    with connect() as conn:
        conn.execute("UPDATE login_settings SET tested_at = now()")
    body = {"is_password_on": password, "is_company_on": True}
    response = root.put("/login-settings/methods", json=body)
    assert response.status_code == 200, response.text


def go(browser, company, url):
    """회사 로그인 화면으로 간다."""
    parts = urlsplit(url)
    assert f"{parts.scheme}://{parts.netloc}{parts.path}" == f"{ISSUER}/authorize"
    company.query = {name: values[0] for name, values in parse_qs(parts.query).items()}


def start(company, to="chat"):
    browser = TestClient(app, follow_redirects=False)
    # 회사 홈페이지의 링크를 누르면 cross-site로 온다
    response = browser.get(
        f"/auth/company/start?app={to}", headers={"Sec-Fetch-Site": "cross-site"}
    )
    assert response.status_code == 303
    go(browser, company, response.headers["Location"])
    return browser


def come_back(browser, company, to="chat", code="good", state=None):
    response = browser.get(
        "/auth/company/callback",
        params={"app": to, "code": code, "state": state or company.query["state"]},
        headers={"Sec-Fetch-Site": "cross-site"},
    )
    assert response.status_code == 303
    return response


def result(response):
    """돌아간 주소에 붙은 오류. 성공하면 None이다."""
    query = parse_qs(urlsplit(response.headers["Location"]).query)
    return query.get("login_error", [None])[0]


def test_회사_계정으로_비밀번호_없이_들어온다(company):
    account = make(email="A@company.example")
    connect_company()
    turn_on()
    browser = start(company)
    assert company.query["redirect_uri"].endswith("/api/client/company/callback")
    assert company.query["code_challenge_method"] == "S256"
    response = come_back(browser, company)
    assert response.headers["Location"] == company_login.SITES["chat"] + "/"
    assert "HttpOnly" in response.headers["Set-Cookie"]
    me = browser.get("/auth/me?app=chat")
    assert me.json()["employee_no"] == account["employee_no"]
    # 비밀 값은 표준대로 한 번 더 바꿔 적어 보낸다
    pair = base64.b64decode(company.auth.removeprefix("Basic ")).decode()
    assert unquote(pair) == "prism:비밀 값/+"

    # 이메일이 바뀌어도 고유 번호로 찾는다
    company.person["email"] = "new@company.example"
    assert result(come_back(start(company), company)) is None
    # 그 이메일을 물려받은 다른 사람은 이 계정으로 들어오지 못한다
    company.person = {"sub": "s-2", "email": "a@company.example"}
    assert result(come_back(start(company), company)) == "other_account"

    # 관리자가 연결을 끊으면 로그인이 풀리고, 다시 찾아 잇는다
    url = f"/accounts/{account['id']}/company-login"
    assert root.delete(url).json()["is_company_linked"] is False
    assert browser.get("/auth/me?app=chat").status_code == 401
    assert result(come_back(start(company), company)) is None


def test_사번으로_찾고_따로_물어본_정보도_쓴다(company):
    account = make()
    company.server["userinfo_endpoint"] = f"{ISSUER}/userinfo"
    company.userinfo = {"sub": "s-1", "staff": account["employee_no"].upper()}
    connect_company(match_by="employee_no", employee_no_claim="staff")
    turn_on()
    assert result(come_back(start(company), company)) is None
    # 다른 사람의 정보가 오면 쓰지 않는다
    root.delete(f"/accounts/{account['id']}/company-login")
    company.userinfo["sub"] = "s-9"
    assert result(come_back(start(company), company)) == "unknown"


def test_직원_표에_없거나_꺼진_사람은_막는다(company):
    connect_company()
    turn_on()
    assert result(come_back(start(company), company)) == "unknown"
    account = make(email="a@company.example")
    company.person["email_verified"] = False
    assert result(come_back(start(company), company)) == "unknown"
    del company.person["email_verified"]
    # 콘솔 권한이 없으면 로그인은 되지만 개발 도구 연결만 쓴다
    browser = start(company, "console")
    assert result(come_back(browser, company, "console")) is None
    assert browser.get("/auth/tools/me").status_code == 200
    assert browser.get("/auth/me?app=console").json()["permissions"] == {}
    assert browser.get("/teams").status_code == 401
    assert result(come_back(start(company), company)) is None
    root.patch(f"/accounts/{account['id']}", json={"is_active": False})
    assert result(come_back(start(company), company)) == "unknown"


@pytest.mark.parametrize(
    "change",
    [
        {"iss": "https://evil.example"},
        {"aud": "other"},
        {"azp": "other"},
        {"nonce": "old"},
        {"nonce": None},
        {"exp": 1},
        {"exp": None},
        {"sub": None},
        {"sub": ""},
    ],
)
def test_회사가_이_로그인에_보낸_토큰만_믿는다(company, change):
    make(email="a@company.example")
    connect_company()
    turn_on()
    company.changes = change
    assert result(come_back(start(company), company)) == "failed"


@pytest.mark.parametrize(
    "change",
    [
        {"key": OTHER_KEY},
        {"kid": "k9"},
        {"algorithm": "none"},
        {"algorithm": "HS256"},
    ],
)
def test_회사의_서명이_아니면_거부한다(company, change):
    make(email="a@company.example")
    connect_company()
    turn_on()
    vars(company).update(change)
    assert result(come_back(start(company), company)) == "failed"


def test_시작한_브라우저에서_한_번만_쓸_수_있다(company):
    make(email="a@company.example")
    connect_company()
    turn_on()
    browser = start(company)
    # 남이 받은 주소를 내 브라우저에서 열어도 그 사람으로 로그인되지 않는다
    stranger = TestClient(app, follow_redirects=False)
    assert result(come_back(stranger, company)) == "expired"
    # 챗봇에서 시작한 로그인으로 콘솔에 들어가지 못한다
    browser.cookies.set("prism_console_try", company.query["state"])
    assert result(come_back(browser, company, "console")) == "expired"
    state = company.query["state"]
    assert result(come_back(browser, company)) is None
    browser.cookies.set("prism_chat_try", state)
    assert result(come_back(browser, company)) == "expired"
    # 시간이 지나면 못 쓴다
    browser = start(company)
    with connect() as conn:
        conn.execute("UPDATE company_login_tries SET expires_at = now()")
    assert result(come_back(browser, company)) == "expired"
    assert result(come_back(start(company), company, code="")) == "cancelled"
    assert result(come_back(start(company), company, code="bad")) == "failed"


def log_in_admin():
    account = make("admin")
    browser = TestClient(app, follow_redirects=False)
    body = {"login_id": account["login_id"], "password": account["password"]}
    assert browser.post("/auth/login", json=body | {"app": "console"}).is_success
    return browser


def test_연결_시험을_통과해야_켤_수_있다(company):
    admin = log_in_admin()
    on = {"is_password_on": True, "is_company_on": True}
    assert admin.post("/login-settings/test").status_code == 502  # 연결 정보 없음
    connect_company()
    assert admin.put("/login-settings/methods", json=on).status_code == 409
    browser = TestClient(app, follow_redirects=False)
    off = browser.get("/auth/company/start?app=chat")
    assert result(off) == "off"

    def test(code="good"):
        response = admin.post("/login-settings/test")
        go(admin, company, response.json()["url"])
        back = come_back(admin, company, "console", code).headers["Location"]
        return parse_qs(urlsplit(back).query)["login_test"][0]

    company.person = {"sub": "s-1"}
    assert test() == "no_value"
    company.key = OTHER_KEY
    assert test() == "failed"
    assert admin.get("/login-settings").json()["tested_at"] is None
    company.key = KEY
    assert test(code="bad") == "refused"
    company.person["email"] = "Nobody@company.example"
    assert test() == "passed"
    settings = admin.get("/login-settings").json()
    assert settings["tested_at"]
    assert settings["test_value"] == "nobody@company.example"
    assert settings["test_name"] is None
    assert admin.put("/login-settings/methods", json=on).status_code == 200
    methods = browser.get("/auth/methods").json()
    assert methods["password"] and methods["company"]

    # 시험은 시작한 관리자의 콘솔 로그인이 살아 있어야 한다
    go(admin, company, admin.post("/login-settings/test").json()["url"])
    del admin.cookies[COOKIES["console"]]
    assert (
        "login_test=expired" in come_back(admin, company, "console").headers["Location"]
    )


def test_비밀번호_로그인을_꺼도_전체_관리자는_들어온다(company):
    connect_company()
    turn_on(password=False)
    log_in_admin()
    # 연결 정보를 바꾸면 회사 로그인은 꺼지지만 직원 비밀번호가 켜지지는 않는다
    settings = connect_company()
    assert (settings["is_password_on"], settings["is_company_on"]) == (False, False)
    log_in_admin()


def set_password_on(is_on):
    body = {"is_password_on": is_on, "is_company_on": False}
    response = root.put("/login-settings/methods", json=body)
    assert response.status_code == 200, response.text
    return response.json()


def log_in(account, password):
    body = {"login_id": account["employee_no"], "password": password, "app": "chat"}
    return TestClient(app).post("/auth/login", json=body).status_code


def test_처음에는_직원_비밀번호를_만들지_않는다(company):
    assert root.get("/login-settings").json()["is_password_on"] is False
    account = make()
    assert account["password"] is None and account["login_id"] is None
    reset = f"/accounts/{account['id']}/reset-password"
    assert root.post(reset).status_code == 409
    # 전체 관리자로 올리면 비밀번호를 만들 수 있고, 다시 내리면 지워진다
    body = {"account_ids": [account["id"]]}
    raised = root.put("/accounts/roles", json=body | {"role": "admin"})
    assert raised.json()[0]["login_id"] is None
    password = root.post(reset).json()["password"]
    assert log_in(account, password) == 200
    keeper = make("admin")  # 마지막 전체 관리자는 내릴 수 없다
    lowered = root.put("/accounts/roles", json=body | {"role": "employee"})
    assert lowered.json()[0]["login_id"] is None
    assert log_in(account, password) == 401
    assert log_in(keeper, keeper["password"]) == 200


def test_직원_비밀번호를_끄면_직원_것만_지운다(company):
    old = make()
    before = set_password_on(True)["password_count"]
    admin, account = make("admin"), make()
    assert log_in(account, account["password"]) == 200
    # 꺼져 있을 때 등록한 직원에게는 따로 만들어 준다
    made = root.post(f"/accounts/{old['id']}/reset-password").json()
    assert log_in(old, made["password"]) == 200
    assert root.get("/login-settings").json()["password_count"] == before + 2
    assert set_password_on(False)["password_count"] == 0
    assert log_in(account, account["password"]) == 401
    assert log_in(admin, admin["password"]) == 200
    # 다시 켜도 예전 비밀번호는 살아나지 않는다
    set_password_on(True)
    assert log_in(account, account["password"]) == 401


def test_비밀_값은_암호화해_저장하고_다시_보여주지_않는다(company):
    admin = log_in_admin()
    body = {"issuer": ISSUER, "client_id": "prism", "client_secret": "my-secret"}
    response = admin.put("/login-settings/connection", json=body)
    assert response.json()["has_secret"] is True
    assert "my-secret" not in response.text
    with connect() as conn:
        saved = conn.execute("SELECT encrypted_secret FROM login_settings").fetchone()
        action = conn.execute(
            "SELECT details FROM admin_actions ORDER BY id DESC LIMIT 1"
        ).fetchone()
    assert b"my-secret" not in saved[0]
    assert "my-secret" not in action[0]
    # 비밀 값을 보내지 않으면 그대로 두고, 주소까지 바꾸면 새로 받는다
    del body["client_secret"]
    assert root.put("/login-settings/connection", json=body).json()["has_secret"]
    body["issuer"] = "https://evil.example"
    assert root.put("/login-settings/connection", json=body).status_code == 422
    body["client_secret"] = ""
    assert not root.put("/login-settings/connection", json=body).json()["has_secret"]


def test_https가_아닌_주소는_받지_않는다(company, monkeypatch):
    monkeypatch.setattr(oidc, "IS_HTTP_ALLOWED", False)
    for issuer in ("http://company.example", "file:///etc/passwd", "https://", "x"):
        body = {"issuer": issuer, "client_id": "prism"}
        response = root.put("/login-settings/connection", json=body)
        assert response.status_code == 422, issuer
    connect_company()
    turn_on()
    company.server["token_endpoint"] = "http://company.example/token"
    browser = TestClient(app, follow_redirects=False)
    assert result(browser.get("/auth/company/start?app=chat")) == "failed"


def test_전체_관리자만_로그인_설정을_다룬다(company):
    set_password_on(True)
    account = make()
    name = f"test-{uuid.uuid4()}"
    team = root.post("/teams", json={"name": name}).json()["id"]
    body = {"account_ids": [account["id"]], "role": "developer", "team_ids": [team]}
    assert root.put("/accounts/roles", json=body).is_success
    browser = TestClient(app)
    body = {"login_id": account["login_id"], "password": account["password"]}
    assert browser.post("/auth/login", json=body | {"app": "console"}).is_success
    assert browser.get("/login-settings").status_code == 403
    assert browser.post("/login-settings/test").status_code == 403
    assert root.delete(f"/teams/{team}").is_success
