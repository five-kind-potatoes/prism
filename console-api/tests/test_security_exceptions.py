"""보안 예외 신청을 실제 DB로 테스트한다. 만든 것은 끝날 때 지운다."""

import os
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from app import gateway
from app.auth import COOKIES, token_hash
from app.db import connect
from app.main import app

root = TestClient(app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"})
MINE = "/auth/me/security-exceptions?app=chat"
ALL = "/security-exceptions"


@pytest.fixture
def world():
    """가드레일 하나에 담은 검사 대상들과 사람들"""
    tag = uuid.uuid4().hex[:8]
    items = {}
    with connect() as conn:
        rail = conn.execute(
            "INSERT INTO guardrails (name) VALUES (%s) RETURNING id", (f"test-{tag}",)
        ).fetchone()[0]
        for position, (name, category, action) in enumerate(
            [
                ("가림", "연락처", "mask"),
                ("막음", "회사 정보", "block"),
                ("기록만", "회사 정보", "log"),
                ("위험", "인증정보", "block"),
                ("안담음", "회사 정보", None),
            ]
        ):
            items[name] = conn.execute(
                "INSERT INTO guardrail_items (name, category, method, find_values)"
                " VALUES (%s, %s, 'word', '{시험단어}') RETURNING id",
                (f"{name}-{tag}", category),
            ).fetchone()[0]
            if action:
                conn.execute(
                    "INSERT INTO guardrail_members VALUES (%s, %s, %s, %s)",
                    (rail, items[name], position, action),
                )
    yield items
    with connect() as conn:
        conn.execute("DELETE FROM login_accounts WHERE employee_no LIKE 'test-se-%'")
        conn.execute("DELETE FROM guardrails WHERE id = %s", (rail,))
        conn.execute(
            "DELETE FROM guardrail_items WHERE id = ANY(%s)", (list(items.values()),)
        )


def hire(role=None):
    """직원을 만들고 (챗봇 브라우저, 콘솔 브라우저)를 돌려준다."""
    with connect() as conn:
        number = conn.execute(
            "INSERT INTO login_accounts (employee_no, name) VALUES (%s, '김직원')"
            " RETURNING id",
            (f"test-se-{uuid.uuid4()}",),
        ).fetchone()[0]
        if role:
            conn.execute(
                "INSERT INTO console_roles (account_id, role) VALUES (%s, %s)",
                (number, role),
            )
        browsers = []
        for to in ("chat", "console"):
            token = uuid.uuid4().hex
            conn.execute(
                "INSERT INTO login_sessions (token_hash, account_id, app, expires_at)"
                " VALUES (%s, %s, %s, now() + interval '1 hour')",
                (token_hash(token), number, to),
            )
            browsers.append(TestClient(app, cookies={COOKIES[to]: token}))
    return browsers


def ask(chat, item, days=7, reason="주소록 정리"):
    return chat.post(MINE, json={"item_id": item, "days": days, "reason": reason})


def decide(browser, request, kind="approve", **body):
    return browser.post(f"{ALL}/{request['id']}/{kind}", json=body or None)


def state_of(chat):
    return chat.get(MINE).json()["requests"][0]["state"]


def test_신청하고_기간을_줄여_승인하고_끝낸다(world):
    chat, _ = hire()
    _, guard = hire("security_admin")
    made = ask(chat, world["가림"])
    assert made.status_code == 201, made.text
    assert ask(chat, world["가림"]).status_code == 409  # 기다리는 신청이 있다
    assert ask(chat, world["막음"]).status_code == 201  # 다른 대상은 된다
    request = made.json()
    found = [
        r for r in guard.get(f"{ALL}?status=pending").json() if r["id"] == request["id"]
    ]
    assert found[0]["is_requestable"] and found[0]["name"] == "김직원"
    assert decide(guard, request, days=8).status_code == 422
    done = decide(guard, request, days=1)
    assert done.status_code == 200, done.text
    with connect() as conn:
        today = conn.execute(
            "SELECT (now() AT TIME ZONE 'Asia/Seoul')::date"
        ).fetchone()[0]
    assert done.json()["through"] == str(today)  # 승인한 날도 하루로 센다
    assert done.json()["state"] == "active"
    assert ask(chat, world["가림"]).status_code == 409  # 적용 중이다
    assert decide(guard, request, days=1).status_code == 409
    stopped = decide(guard, request, "stop")
    assert (stopped.json()["state"], stopped.json()["stopped_by"]) == (
        "ended",
        "김직원",
    )
    assert decide(guard, request, "stop").status_code == 409
    assert ask(chat, world["가림"]).status_code == 201  # 끝난 뒤에는 다시 신청한다


def test_마지막_날이_지나면_저절로_끝난다(world):
    chat, _ = hire()
    request = ask(chat, world["가림"]).json()
    assert decide(root, request, days=3).json()["state"] == "active"
    with connect() as conn:
        conn.execute(
            "UPDATE security_exceptions SET through ="
            " (now() AT TIME ZONE 'Asia/Seoul')::date - 1 WHERE id = %s",
            (request["id"],),
        )
    assert state_of(chat) == "ended"
    assert ask(chat, world["가림"]).status_code == 201


def test_막거나_가리는_것_가운데_위험하지_않은_것만_신청한다(world, monkeypatch):
    monkeypatch.setattr(gateway, "PII_URL", "")
    chat, _ = hire()
    offered = {item["id"] for item in chat.get(MINE).json()["items"]}
    assert offered & set(world.values()) == {world["가림"], world["막음"]}
    for name in ("기록만", "위험", "안담음"):
        assert ask(chat, world[name]).status_code == 409, name
    with connect() as conn:
        built_in = dict(
            conn.execute(
                "SELECT built_in, id FROM guardrail_items WHERE built_in IS NOT NULL"
            ).fetchall()
        )
    for kind in ("rrn", "passport", "license", "card", "password", "key"):
        assert built_in[kind] not in offered, kind
    assert built_in["phone"] in offered
    for body in ({"days": 0}, {"days": 31}, {"reason": " "}):
        assert ask(chat, world["가림"], **body).status_code == 422, body


def test_그사이_위험한_대상이_되거나_지워지면_승인하지_못한다(world):
    chat, _ = hire()
    first = ask(chat, world["가림"]).json()
    second = ask(chat, world["막음"]).json()
    with connect() as conn:
        conn.execute(
            "UPDATE guardrail_items SET category = '인증정보' WHERE id = %s",
            (world["가림"],),
        )
        conn.execute(
            "DELETE FROM guardrail_members WHERE item_id = %s", (world["막음"],)
        )
        conn.execute("DELETE FROM guardrail_items WHERE id = %s", (world["막음"],))
    for request in (first, second):
        assert decide(root, request, days=1).status_code == 409
        assert decide(root, request, "reject", comment="대상 변경").status_code == 200


def test_반려하면_이유를_보이고_취소는_본인만_한다(world):
    chat, _ = hire()
    other, _ = hire()
    request = ask(chat, world["가림"]).json()
    assert decide(root, request, "reject", comment="사유 부족").status_code == 200
    mine = chat.get(MINE).json()["requests"][0]
    assert (mine["state"], mine["comment"]) == ("rejected", "사유 부족")
    assert other.get(MINE).json()["requests"] == []
    request = ask(chat, world["가림"]).json()
    path = f"/auth/me/security-exceptions/{request['id']}?app=chat"
    assert other.delete(path).status_code == 409
    assert chat.delete(path).status_code == 204
    assert chat.delete(path).status_code == 409
    assert decide(root, request, days=1).status_code == 409


def test_보안_관리자만_처리하고_감사자는_보기만_한다(world):
    chat, console = hire()
    _, auditor = hire("auditor")
    request = ask(chat, world["가림"]).json()
    assert TestClient(app).get(MINE).status_code == 401
    assert console.get(ALL).status_code == 401
    assert auditor.get(ALL).status_code == 200
    for kind, body in (
        ("approve", {"days": 1}),
        ("reject", {"comment": "a"}),
        ("stop", {}),
    ):
        assert decide(auditor, request, kind, **body).status_code == 403
        missing = {"id": 2**62}
        assert decide(root, missing, kind, **body).status_code == 404


def test_동시에_승인해도_한_번만_처리된다(world):
    chat, _ = hire()
    request = ask(chat, world["가림"]).json()
    with ThreadPoolExecutor(4) as pool:
        results = pool.map(
            lambda _: decide(root, request, days=1).status_code, range(4)
        )
    assert sorted(results) == [200, 409, 409, 409]
