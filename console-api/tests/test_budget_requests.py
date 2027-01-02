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


def ask(chat, amount="5", reason="보고서 작성", path=None, title="번역 비용"):
    """path는 (직원 번호, 구분)의 목록. 주지 않으면 본인이 혼자 결재해 바로 담당자에게 간다."""
    if path is None:
        token = next(iter(chat.cookies.values()), "")
        with connect() as conn:
            row = conn.execute(
                "SELECT account_id FROM login_sessions WHERE token_hash = %s",
                (token_hash(token),),
            ).fetchone()
        path = [(row[0] if row else 1, "결재")]
    steps = [{"account_id": who, "kind": kind} for who, kind in path]
    body = {"amount_usd": amount, "title": title, "reason": reason, "path": steps}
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


def test_팀의_기본_한도에서도_늘어난다(teams):
    _, team, _ = teams
    number, chat, _ = hire(team, limit=None)
    path = f"/teams/{team}/employee-limit"
    root.put(path, json={"default_user_limit_usd": 10})
    request = ask(chat).json()
    assert decide(root, team, request).status_code == 200
    assert limit_of(number) == 15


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


def turn(browser, request, kind="approve", app="chat"):
    path = f"{MINE}/received/{request['id']}/{kind}?app={app}"
    return browser.post(
        path, json={"comment": "다음 달에"} if kind == "reject" else None
    )


def inbox(browser):
    return browser.get(f"{MINE}/received?app=chat").json()


def test_결재경로를_차례로_거친_뒤_예산_담당자가_승인한다(teams):
    _, team, other = teams
    number, chat, _ = hire(team)
    first, checker, _ = hire(other)
    last, signer, _ = hire(team)
    _, _, lead = hire(team, role="org_manager")
    path = [(first, "검토"), (last, "결재")]
    request = ask(chat, path=path).json()
    assert (request["title"], request["state"]) == ("번역 비용", "pending")
    assert [s["status"] for s in request["steps"]] == ["pending", "waiting"]
    # 차례가 아닌 사람과 담당자는 아직 처리할 수 없다
    assert inbox(signer) == []
    assert turn(signer, request).status_code == 409
    assert turn(chat, request).status_code == 404
    assert decide(lead, team, request).status_code == 409
    assert decide(lead, team, request, "reject").status_code == 409
    [mine] = inbox(checker)
    assert (mine["my_kind"], mine["is_my_turn"], mine["is_final"]) == (
        "검토",
        True,
        False,
    )
    assert (float(mine["now_limit_usd"]), float(mine["used_usd"])) == (10, 0)
    evil = {"Sec-Fetch-Site": "cross-site"}
    url = f"{MINE}/received/{request['id']}/approve?app=chat"
    assert checker.post(url, headers=evil).status_code == 403
    assert turn(checker, request).status_code == 200
    assert turn(checker, request).status_code == 409
    # 처리한 뒤에는 신청한 직원의 사용액을 보내지 않는다
    assert inbox(checker)[0]["used_usd"] is None
    done = turn(signer, request)
    assert (done.status_code, done.json()["state"]) == (200, "review")
    assert limit_of(number) == 10
    [row] = lead.get("/budget-requests?status=pending").json()
    assert (row["state"], row["is_solo"]) == ("review", False)
    assert decide(lead, team, row).json()["state"] == "approved"
    assert limit_of(number) == 15


def test_결재자가_반려하면_거기서_끝난다(teams):
    _, team, _ = teams
    number, chat, _ = hire(team)
    first, checker, _ = hire(team)
    last, signer, _ = hire(team)
    request = ask(chat, path=[(first, "검토"), (last, "전결")]).json()
    assert turn(checker, request, "reject").json()["status"] == "rejected"
    assert turn(signer, request).status_code == 409
    assert decide(root, team, request).status_code == 409
    [mine] = chat.get(f"{MINE}?app=chat").json()
    assert (mine["comment"], mine["decided_by"]) == ("다음 달에", None)
    assert [s["status"] for s in mine["steps"]] == ["rejected", "waiting"]
    assert limit_of(number) == 10
    assert ask(chat).status_code == 201  # 새로 신청할 수 있다


def test_최종_결재자가_없으면_신청할_수_없다(teams):
    _, team, _ = teams
    number, chat, _ = hire(team)
    other, _, _ = hire(team)
    assert ask(chat, path=[]).status_code == 422
    assert ask(chat, path=[(other, "검토")]).status_code == 422
    assert ask(chat, path=[(number, "검토"), (other, "결재")]).status_code == 422
    assert ask(chat, title=" ").status_code == 422
    root.patch(f"/accounts/{other}", json={"is_active": False})
    assert ask(chat, path=[(other, "결재")]).status_code == 409
    assert chat.get(f"{MINE}?app=chat").json() == []  # 경로가 틀리면 신청도 남지 않는다


def test_결재경로_없이_낸_옛_신청은_바로_담당자가_처리한다(teams):
    _, team, _ = teams
    number, chat, _ = hire(team)
    with connect() as conn:
        conn.execute(
            "INSERT INTO budget_requests (account_id, team_id, amount_usd, reason)"
            " VALUES (%s, %s, 5, '보고서')",
            (number, team),
        )
    [mine] = chat.get(f"{MINE}?app=chat").json()
    assert (mine["state"], mine["steps"], mine["title"]) == ("review", [], None)
    assert decide(root, team, mine).status_code == 200


def test_한도가_없던_직원은_승인한_금액이_새_한도가_된다(teams):
    _, team, _ = teams
    number, chat, _ = hire(team, limit=None)
    request = ask(chat, "20").json()
    assert decide(root, team, request, seen_limit_usd="0").status_code == 409
    done = decide(root, team, request, approved_usd="15", seen_limit_usd=None)
    assert done.status_code == 200, done.text
    assert limit_of(number) == 15


def test_전자결재를_쓰지_않으면_경로_없이_바로_담당자에게_간다(teams):
    _, team, _ = teams
    _, before, _ = hire(team)
    _, chat, _ = hire(team)
    boss, _, _ = hire(team)
    ask(before, path=[(boss, "결재")])
    rules = "/auth/me/approval-rules?app=chat"
    assert chat.get(rules).json() == {"budget": True, "exception": True}
    with connect() as conn:
        conn.execute("UPDATE company_policy SET approves_budget = false")
    try:
        assert chat.get(rules).json() == {"budget": False, "exception": True}
        assert ask(chat, path=[]).status_code == 201
        [mine] = chat.get(f"{MINE}?app=chat").json()
        assert (mine["state"], mine["steps"]) == ("review", [])
        # 먼저 낸 신청은 원래 경로대로 끝낸다
        [old] = before.get(f"{MINE}?app=chat").json()
        assert old["state"] != "review" and len(old["steps"]) == 1
        assert decide(root, team, mine).status_code == 200
    finally:
        with connect() as conn:
            conn.execute("UPDATE company_policy SET approves_budget = true")
