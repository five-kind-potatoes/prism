"""공급사 키는 실제로 쓰는 키일 수 있으므로, 테스트가 바꾼 내용은 저장하지 않는다."""

import os
from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient

from app import crypto, models, providers
from app.db import connect
from app.main import app

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)
# gateway-api/provider_key_test.go에 같은 값이 있다
SECRET = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="
SEALED = (
    "0000000000000000000000007dd798aad05ff79063cdd0b82a683df20de5d91360eee135325575"
)


@pytest.fixture
def box(monkeypatch):
    box = crypto.load_box(SECRET)
    monkeypatch.setattr(crypto, "box", box)
    return box


@pytest.fixture
def conn(monkeypatch):
    """테스트하는 동안의 변경을 한 연결에 모았다가 모두 취소한다."""
    conn = connect()

    @contextmanager
    def shared():
        yield conn

    monkeypatch.setattr(providers, "connect", shared)
    monkeypatch.setattr(models, "connect", shared)
    yield conn
    conn.rollback()
    conn.close()


def stored(conn, provider="openai"):
    return conn.execute(
        "SELECT encrypted_key FROM provider_keys WHERE provider = %s", (provider,)
    ).fetchone()[0]


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/providers"),
        ("POST", "/providers"),
        ("PUT", "/providers/openai/key"),
        ("DELETE", "/providers/openai"),
    ],
)
def test_관리자_토큰이_없으면_거부한다(method, path):
    response = TestClient(app).request(method, path, json={"key": "a"})
    assert response.status_code == 401


def test_키는_암호화해_저장하고_응답에_보이지_않는다(box, conn):
    response = client.put("/providers/openai/key", json={"key": " sk-test-key\n"})
    assert response.status_code == 200
    sealed = stored(conn)
    assert b"sk-test-key" not in sealed
    assert box.decrypt(sealed[:12], sealed[12:], b"openai") == b"sk-test-key"

    listed = client.get("/providers")
    assert "openai" in [p["provider"] for p in listed.json()]
    assert "sk-test-key" not in response.text + listed.text

    client.put("/providers/openai/key", json={"key": "sk-new"})
    sealed = stored(conn)
    assert box.decrypt(sealed[:12], sealed[12:], b"openai") == b"sk-new"


def test_gateway_api와_같은_방식으로_암호화한다(box, monkeypatch):
    monkeypatch.setattr(crypto.os, "urandom", lambda n: bytes(n))
    assert crypto.seal_key(box, "openai", "sk-test-key").hex() == SEALED


@pytest.mark.parametrize("key", ["", "  ", "sk 띄어쓰기", "sk-비밀", "a" * 501])
def test_잘못된_키는_거부하고_오류에_담지_않는다(box, key):
    response = client.put("/providers/openai/key", json={"key": key})
    assert response.status_code == 422
    assert "비밀" not in response.text


def test_모르는_공급사는_거부한다(box):
    assert client.put("/providers/fake/key", json={"key": "a"}).status_code == 404
    assert client.delete("/providers/no-such").status_code == 404


NEW = {"name": "test-ai", "base_url": "https://api.test-ai.com/v1/", "key": "sk-new-ai"}
PRICES = dict.fromkeys(
    ("input_price", "cached_price", "cache_write_price", "output_price"), 1
)


def test_공급사를_추가하면_모델을_등록할_수_있다(box, conn):
    model = {"provider": "test-ai", "model": "m"} | PRICES
    assert client.post("/models", json=model).status_code == 422

    added = client.post("/providers", json=NEW)
    assert added.status_code == 201
    assert added.json()["base_url"] == "https://api.test-ai.com/v1"
    listed = client.get("/providers")
    assert listed.json()[-1] == added.json()
    assert "sk-new-ai" not in added.text + listed.text
    sealed = stored(conn, "test-ai")
    assert box.decrypt(sealed[:12], sealed[12:], b"test-ai") == b"sk-new-ai"
    assert client.post("/providers", json=NEW).status_code == 409

    assert client.post("/models", json=model).status_code == 201
    assert client.delete("/providers/test-ai").status_code == 409


def test_모델이_없는_공급사만_키와_함께_지운다(box, conn):
    client.post("/providers", json=NEW)
    assert client.delete("/providers/test-ai").status_code == 200
    assert "test-ai" not in [p["provider"] for p in client.get("/providers").json()]
    keys = conn.execute("SELECT 1 FROM provider_keys WHERE provider = 'test-ai'")
    assert keys.fetchone() is None
    assert client.delete("/providers/openai").status_code == 409


@pytest.mark.parametrize(
    "url",
    [
        "",
        "http://api.test-ai.com/v1",
        "https://localhost/v1",
        "https://127.0.0.1/v1",
        "https://169.254.169.254/latest",
        "https://[::1]/v1",
        "https://2130706433/v1",
        "https://api.test-ai.com:8443/v1",
        "https://user:pw@api.test-ai.com/v1",
        "https://api.test-ai.com/v1?key=a",
        "https://api.test-ai.com/v1#a",
        "https://api.test-ai.com/v1/chat/completions",
        "https://api.test-ai.com/v1\nx",
    ],
)
def test_안전하지_않은_주소는_거부한다(box, conn, url):
    response = client.post("/providers", json=NEW | {"base_url": url})
    assert response.status_code == 422


@pytest.mark.parametrize("name", ["", "Test", "한글", "a/b", "fake", "a" * 51])
def test_잘못된_공급사_이름은_거부한다(box, conn, name):
    assert client.post("/providers", json=NEW | {"name": name}).status_code == 422


def test_마스터_키가_없으면_저장하지_않는다(monkeypatch):
    monkeypatch.setattr(crypto, "box", None)
    response = client.put("/providers/openai/key", json={"key": "sk-a"})
    assert response.status_code == 503


@pytest.mark.parametrize("secret", ["짧음", "c2hvcnQ="])
def test_잘못된_마스터_키면_서버를_켜지_않는다(secret):
    with pytest.raises(RuntimeError):
        crypto.load_box(secret)
