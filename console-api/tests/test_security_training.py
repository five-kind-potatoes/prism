"""학습용 보안 로그의 설정과 내려받기를 실제 DB로 테스트한다. 문장은 지어낸 것이다."""

import base64
import json
import os
import uuid

import pytest
from fastapi.testclient import TestClient

from app import crypto
from app.auth import NEEDED, ROLES
from app.db import connect
from app.main import app

root = TestClient(app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"})
PATH = "/security/training"


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    box = crypto.load_box(base64.b64encode(b"k" * 32).decode())
    monkeypatch.setattr(crypto, "box", box)
    monkeypatch.setattr("app.security_training.PAGE", 2)
    yield
    root.delete(PATH)
    root.put(PATH, json={"is_on": False, "keep_days": 7})


def add(text: str) -> None:
    log_id = uuid.uuid4()
    sealed = crypto.seal_key(
        crypto.box, f"training:{log_id}", json.dumps({"text": text, "spans": []})
    )
    with connect() as conn:
        conn.execute(
            "INSERT INTO security_training_logs (id, created_at, source, result,"
            " confidential_score, is_confidential, checked_by, sealed_sample)"
            " VALUES (%s, now(), 'chat', 'pass', 0.2, false, 'gemma', %s)",
            (log_id, sealed),
        )


def test_settings():
    first = root.get(PATH).json()
    assert (first["is_on"], first["keep_days"]) == (False, 7)
    saved = root.put(PATH, json={"is_on": True, "keep_days": 3}).json()
    assert (saved["is_on"], saved["keep_days"]) == (True, 3)
    assert root.get(PATH).json() == saved
    for days in (0, 8):  # 원문은 7일을 넘겨 둘 수 없다
        body = {"is_on": True, "keep_days": days}
        assert root.put(PATH, json=body).status_code == 422


def test_download_is_recorded():
    assert root.post(f"{PATH}/download").status_code == 404
    for i in range(5):
        add(f"문장 {i}")
    got = root.post(f"{PATH}/download")
    lines = [json.loads(line) for line in got.text.splitlines()]
    assert [line["text"] for line in lines] == [f"문장 {i}" for i in range(5)]
    assert lines[0]["is_confidential"] is False
    action = root.get("/admin-actions").json()[0]
    assert action["path"] == f"{PATH}/download"

    assert root.get(PATH).json()["ready"] == 5
    assert root.delete(PATH).status_code == 204
    assert root.get(PATH).json()["ready"] == 0


def test_wrong_master_key(monkeypatch):
    add("문장")
    monkeypatch.setattr(crypto, "box", None)
    assert root.post(f"{PATH}/download").status_code == 503


def test_only_security_admin():
    needed = {name for (_, path), name in NEEDED.items() if path.startswith(PATH)}
    assert needed == {"security.edit"}
    assert [r for r, names in ROLES.items() if "security.edit" in names] == [
        "security_admin"
    ]
