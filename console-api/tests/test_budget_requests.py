"""직원의 예산 신청을 실제 DB로 테스트한다. 만든 것은 끝날 때 지운다."""

import os
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from app.auth import COOKIES, token_hash
from app.db import connect
from app.main import app

root = TestClient(app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"})
MINE = "/auth/me/budget-requests"


@pytest.fixture
def teams():
    """본부, 그 아래 팀, 상관없는 팀"""
    with connect() as conn:
        ids = []
        for parent in (None, 0, None):
            ids.append(
                conn.execute(
                    "INSERT INTO teams (name, parent_id) VALUES (%s, %s) RETURNING id",
                    (f"test-{uuid.uuid4()}", None if parent is None else ids[parent]),
                ).fetchone()[0]
            )
    yield ids
    with connect() as conn:
        conn.execute("DELETE FROM budget_requests WHERE team_id = ANY(%s)", (ids,))
        conn.execute("DELETE FROM login_accounts WHERE team_id = ANY(%s)", (ids,))
        conn.execute("DELETE FROM login_accounts WHERE employee_no LIKE 'test-br-%'")
        for team in reversed(ids):
            conn.execute("DELETE FROM teams WHERE id = %s", (team,))


def hire(team, limit=10, role=None, scope=None):
    """직원을 만들고 (번호, 챗봇 브라우저, 콘솔 브라우저)를 돌려준다."""
    with connect() as conn:
        number = conn.execute(
            "INSERT INTO login_accounts (employee_no, name, team_id, monthly_limit_usd)"
            " VALUES (%s, '김직원', %s, %s) RETURNING id",
            (f"test-br-{uuid.uuid4()}", team, limit),
        ).fetchone()[0]
        if role:
            conn.execute(
                "INSERT INTO console_roles (account_id, team_id, role)"
                " VALUES (%s, %s, %s)",
                (number, scope or team, role),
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
    return number, *browsers


def ask(chat, amount="5", reason="보고서 작성"):
    body = {"amount_usd": amount, "reason": reason}
    return chat.post(f"{MINE}?app=chat", json=body)


def decide(browser, team, request, kind="approve", **body):
    if kind == "approve":
        body = {"approved_usd": "5", "seen_limit_usd": "10"} | body
    else:
        body = {"comment": "다음 달에 다시 신청해 주세요"} | body
    path = f"/teams/{team}/budget-requests/{request['id']}/{kind}"
    return browser.post(path, json=body)


def limit_of(number):
    [row] = [r for r in root.get("/employee-limits").json() if r["id"] == number]
    return float(row["limit_usd"])


def test_직원이_신청하고_팀장이_승인하면_한도가_늘어난다(teams):
    _, team, _ = teams
    number, chat, _ = hire(team)
    _, _, lead = hire(team, role="org_manager")
    made = ask(chat)
    assert made.status_code == 201, made.text
    assert ask(chat).status_code == 409  # 기다리는 신청은 하나다
    [row] = lead.get("/budget-requests?status=pending").json()
    assert (row["account_id"], row["team_id"], float(row["amount_usd"])) == (
        number,
        team,
        5,
    )
    done = decide(lead, team, row, approved_usd="3")
    assert done.status_code == 200, done.text
    assert limit_of(number) == 13
    [mine] = chat.get(f"{MINE}?app=chat").json()
    assert (mine["status"], mine["decided_by"]) == ("approved", "김직원")
    assert (float(mine["approved_usd"]), float(mine["limit_usd"])) == (3, 13)
    # 끝난 신청은 다시 처리할 수 없고, 직원은 새로 신청할 수 있다
    assert decide(lead, team, row).status_code == 409
    assert decide(lead, team, row, "reject").status_code == 409
    assert ask(chat).status_code == 201
    assert chat.get(f"{MINE}?app=chat").json()[0]["title"] is None  # 제목은 없어도 된다
    # 전자결재는 지난 신청까지 더 많이 읽는다
    assert len(chat.get(f"{MINE}?app=chat&limit=1").json()) == 1
    assert len(chat.get(f"{MINE}?app=chat&limit=200").json()) == 2


def test_팀의_기본_한도에서도_늘어난다(teams):
    _, team, _ = teams
    number, chat, _ = hire(team, limit=None)
    path = f"/teams/{team}/employee-limit"
    root.put(path, json={"default_user_limit_usd": 10})
    request = ask(chat).json()
    assert decide(root, team, request).status_code == 200
    assert limit_of(number) == 15


def test_한도가_없는_직원은_승인한_금액이_새_한도가_된다(teams):
    _, team, _ = teams
    number, chat, _ = hire(team, limit=None)
    made = ask(chat)
    assert made.status_code == 201, made.text
    request = made.json()
    assert decide(root, team, request, seen_limit_usd="0").status_code == 409
    done = decide(root, team, request, seen_limit_usd=None)
    assert done.status_code == 200, done.text
    assert (float(done.json()["limit_usd"]), limit_of(number)) == (5, 5)


def test_반려하면_한도는_그대로고_이유가_보인다(teams):
    _, team, _ = teams
    number, chat, _ = hire(team)
    request = ask(chat).json()
    assert decide(root, team, request, "reject", comment=" ").status_code == 422
    assert decide(root, team, request, "reject").status_code == 200
    [mine] = chat.get(f"{MINE}?app=chat").json()
    assert mine["status"] == "rejected"
    assert mine["comment"] == "다음 달에 다시 신청해 주세요"
    assert limit_of(number) == 10


def test_맡은_조직의_신청만_처리한다(teams):
    top, team, other = teams
    _, chat, console = hire(team)
    _, _, head = hire(None, role="org_manager", scope=top)
    _, _, stranger = hire(other, role="org_manager")
    _, _, coder = hire(team, role="developer")
    request = ask(chat).json()
    assert console.get("/budget-requests").status_code == 401  # 신청한 직원
    assert coder.get("/budget-requests").status_code == 403
    assert decide(coder, team, request).status_code == 403
    assert stranger.get("/budget-requests").json() == []
    assert decide(stranger, team, request).status_code == 403
    assert decide(stranger, other, request).status_code == 404  # 팀 번호를 바꿔 보냄
    # 팀장이 없어도 위 조직을 맡은 사람이 처리한다
    assert [r["id"] for r in head.get("/budget-requests").json()] == [request["id"]]
    assert decide(head, team, request).status_code == 200


def test_팀을_옮기면_새_팀에서_처리한다(teams):
    _, team, other = teams
    number, chat, _ = hire(team)
    request = ask(chat).json()
    with connect() as conn:
        conn.execute(
            "UPDATE login_accounts SET team_id = %s WHERE id = %s", (other, number)
        )
    assert decide(root, team, request).status_code == 404
    done = decide(root, other, request)
    assert (done.status_code, done.json()["team_id"]) == (200, other)


def test_본_한도가_바뀌었거나_신청보다_많으면_승인하지_않는다(teams):
    _, team, _ = teams
    number, chat, _ = hire(team)
    request = ask(chat).json()
    assert decide(root, team, request, approved_usd="6").status_code == 422
    assert decide(root, team, request, approved_usd="0").status_code == 422
    assert decide(root, team, request, seen_limit_usd="9").status_code == 409
    root.patch(f"/accounts/{number}", json={"is_active": False})
    assert decide(root, team, request).status_code == 409  # 중지된 직원
    assert limit_of_db(number) == 10


def limit_of_db(number):
    with connect() as conn:
        return conn.execute(
            "SELECT monthly_limit_usd FROM login_accounts WHERE id = %s", (number,)
        ).fetchone()[0]


def test_동시에_승인해도_한_번만_늘어난다(teams):
    _, team, _ = teams
    number, chat, _ = hire(team)
    request = ask(chat).json()
    with ThreadPoolExecutor(5) as pool:
        codes = list(
            pool.map(lambda _: decide(root, team, request).status_code, range(5))
        )
    assert sorted(codes) == [200, 409, 409, 409, 409]
    assert limit_of(number) == 15


def test_본인의_신청만_보고_취소한다(teams):
    _, team, _ = teams
    _, chat, _ = hire(team)
    _, other, _ = hire(team)
    request = ask(chat).json()
    path = f"{MINE}/{request['id']}?app=chat"
    assert other.get(f"{MINE}?app=chat").json() == []
    assert other.delete(path).status_code == 409
    evil = {"Sec-Fetch-Site": "cross-site"}
    assert chat.delete(path, headers=evil).status_code == 403
    assert chat.delete(path).status_code == 204
    assert chat.delete(path).status_code == 409
    assert chat.get(f"{MINE}?app=chat").json()[0]["status"] == "canceled"
    assert ask(chat).status_code == 201


def test_잘못된_신청은_받지_않는다(teams):
    _, chat, _ = hire(teams[1])
    for amount in ("0", "-1", "0.001", "1000001"):
        assert ask(chat, amount).status_code == 422, amount
    assert ask(chat, "1000000").status_code == 422  # 지금 한도와 더하면 넘는다
    assert ask(chat, reason="  ").status_code == 422
    assert ask(chat, reason="가" * 501).status_code == 422
    _, alone, _ = hire(None)
    assert ask(alone).status_code == 409
    nobody = TestClient(app)
    assert ask(nobody).status_code == 401
    assert nobody.get(f"{MINE}?app=chat").status_code == 401
    assert nobody.get("/budget-requests").status_code == 401
