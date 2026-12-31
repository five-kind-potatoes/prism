"""공급사 키는 실제로 쓰는 키일 수 있으므로, 테스트가 바꾼 내용은 저장하지 않는다."""

import os
from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient

from app import crypto, providers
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
    yield conn
    conn.rollback()
    conn.close()


def stored(conn, provider="openai"):
    return conn.execute(
        "SELECT encrypted_key FROM provider_keys WHERE provider = %s", (provider,)
    ).fetchone()[0]


@pytest.mark.parametrize(
    ("method", "path"), [("GET", "/providers"), ("PUT", "/providers/openai/key")]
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


def test_Gemini_공급사_키도_암호화해_저장한다(box, conn):
    response = client.put("/providers/gemini/key", json={"key": "AIza-test-key"})
    assert response.status_code == 200
    sealed = stored(conn, "gemini")
    assert b"AIza-test-key" not in sealed
    assert box.decrypt(sealed[:12], sealed[12:], b"gemini") == b"AIza-test-key"


def test_gateway_api와_같은_방식으로_암호화한다(box, monkeypatch):
    monkeypatch.setattr(crypto.os, "urandom", lambda n: bytes(n))
    assert crypto.seal_key(box, "openai", "sk-test-key").hex() == SEALED


@pytest.mark.parametrize("key", ["", "  ", "sk 띄어쓰기", "sk-비밀", "a" * 501])
def test_잘못된_키는_거부하고_오류에_담지_않는다(box, key):
    response = client.put("/providers/openai/key", json={"key": key})
    assert response.status_code == 422
    assert "비밀" not in response.text


def test_모르는_공급사는_거부한다(box):
    assert client.put("/providers/fake/key", json={"key": "a"}).status_code == 422


def test_마스터_키가_없으면_저장하지_않는다(monkeypatch):
    monkeypatch.setattr(crypto, "box", None)
    response = client.put("/providers/openai/key", json={"key": "sk-a"})
    assert response.status_code == 503


@pytest.mark.parametrize("secret", ["짧음", "c2hvcnQ="])
def test_잘못된_마스터_키면_서버를_켜지_않는다(secret):
    with pytest.raises(RuntimeError):
        crypto.load_box(secret)
