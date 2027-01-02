"""보안 예외 신청을 실제 DB로 테스트한다. 만든 것은 끝날 때 지운다."""

import os
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from app import gateway
from app.auth import COOKIES, token_hash
from app.db import connect
from app.main import app

root = TestClient(app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"})
MINE = "/auth/me/security-exceptions?app=console"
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


@pytest.fixture
def teams():
    """본부와 그 아래 팀"""
    tag = uuid.uuid4().hex[:8]
    with connect() as conn:
        top = conn.execute(
            "INSERT INTO teams (name) VALUES (%s) RETURNING id", (f"본부-{tag}",)
        ).fetchone()[0]
        team = conn.execute(
            "INSERT INTO teams (name, parent_id) VALUES (%s, %s) RETURNING id",
            (f"팀-{tag}", top),
        ).fetchone()[0]
    yield top, team, tag
    with connect() as conn:
        conn.execute("DELETE FROM login_accounts WHERE employee_no LIKE 'test-se-%'")
        for number in (team, top):
            conn.execute("DELETE FROM teams WHERE id = %s", (number,))


def hire(name="김직원", role=None, team=None, position=None):
    """직원을 만들고 콘솔에 로그인한 브라우저를 돌려준다. 역할이 없어도 신청하고 결재한다."""
    with connect() as conn:
        number = conn.execute(
            "INSERT INTO login_accounts (employee_no, name, team_id, position_id)"
            " VALUES (%s, %s, %s, (SELECT id FROM positions WHERE name = %s))"
            " RETURNING id",
            (f"test-se-{uuid.uuid4()}", name, team, position),
        ).fetchone()[0]
        if role:
            conn.execute(
                "INSERT INTO console_roles (account_id, role) VALUES (%s, %s)",
                (number, role),
            )
        token = uuid.uuid4().hex
        conn.execute(
            "INSERT INTO login_sessions (token_hash, account_id, app, expires_at)"
            " VALUES (%s, %s, 'console', now() + interval '1 hour')",
            (token_hash(token), number),
        )
    browser = TestClient(app, cookies={COOKIES["console"]: token})
    browser.number = number
    return browser


def today():
    with connect() as conn:
        return conn.execute(
            "SELECT (now() AT TIME ZONE 'Asia/Seoul')::date"
        ).fetchone()[0]


def period(start=0, end=0):
    """오늘부터 센 날수로 기간을 만든다"""
    return {
        "start_on": str(today() + timedelta(start)),
        "end_on": str(today() + timedelta(end)),
    }


def path_of(path):
    """사람만 적으면 마지막 사람은 결재, 앞사람은 검토로 넣는다."""
    steps = []
    for n, who in enumerate(path, 1):
        kind = "결재" if n == len(path) else "검토"
        who, kind = who if isinstance(who, tuple) else (who, kind)
        step = {"account_id": getattr(who, "number", who), "kind": kind}
        if kind in ("연가", "출장", "교육"):
            step |= {"kind": "공석", "absence": kind}
        steps.append(step)
    return steps


def ask(mine, path, *items, reason="주소록 정리", start=0, end=6):
    body = {
        "item_ids": list(items),
        "path": path_of(path),
        "title": "연락처 정리",
        "reason": reason,
        **period(start, end),
    }
    return mine.post(MINE, json=body)


def decide(browser, request, kind="approve", **body):
    path = f"/auth/me/security-exceptions/received/{request['id']}/{kind}"
    return browser.post(f"{path}?app=console", json=body or None)


def review(browser, request, kind="approve", **body):
    """보안 관리자가 처리한다. 보낼 곳을 적지 않으면 외부 AI로 승인한다"""
    if kind == "approve":
        body = {"sends_to": "external", **body}
    return browser.post(f"{ALL}/{request['id']}/{kind}", json=body or None)


def allow(boss, request, **body):
    """결재를 마치고 보안 관리자가 승인한다"""
    assert decide(boss, request).json()["state"] == "review"
    return review(root, request, **body)


def stop(browser, request):
    return browser.post(f"{ALL}/{request['id']}/stop")


def received(browser):
    return browser.get("/auth/me/security-exceptions/received?app=console").json()


def last(mine):
    return mine.get(MINE).json()["requests"][0]


def steps_of(found):
    return [(step["name"], step["status"]) for step in found["steps"]]


def test_결재가_순서대로_끝나고_관리자가_승인해야_허용된다(world):
    mine, first, second = hire(), hire("박결재"), hire("최결재")
    guard, auditor = hire("정보안", role="security_admin"), hire(role="auditor")
    made = ask(mine, [first, second], world["가림"], world["막음"])
    assert made.status_code == 201, made.text
    request = made.json()
    assert [i["name"].split("-")[0] for i in request["items"]] == ["가림", "막음"]
    assert steps_of(request) == [("박결재", "pending"), ("최결재", "waiting")]
    assert received(second) == []  # 차례가 와야 보인다
    assert decide(second, request).status_code == 409
    for other in (mine, hire()):
        assert decide(other, request).status_code == 404
    assert TestClient(app).get(MINE).status_code == 401
    [found] = received(first)
    assert found["is_my_turn"] and not found["is_final"] and found["name"] == "김직원"
    assert review(guard, request).status_code == 409  # 결재 중에는 승인하지 못한다
    assert decide(first, request).status_code == 200
    assert not received(first)[0]["is_my_turn"]
    assert decide(first, request).status_code == 409
    assert last(mine)["state"] == "pending"  # 아직 허용되지 않았다
    assert steps_of(last(mine)) == [("박결재", "approved"), ("최결재", "pending")]
    assert received(second)[0]["is_final"]
    assert found["title"] == "연락처 정리"
    assert (found["my_kind"], found["my_at"]) == ("검토", None)
    assert received(first)[0]["my_at"] is not None  # 처리한 결재는 처리한 때를 보인다
    assert review(guard, request).status_code == 409
    assert decide(second, request).json()["state"] == "review"
    assert decide(second, request).status_code == 409
    waiting = last(mine)
    assert (waiting["status"], waiting["state"]) == ("pending", "review")
    assert (waiting["since"], waiting["decided_by"]) == (None, None)
    for other, code in ((mine, 401), (second, 401), (auditor, 403)):
        assert review(other, request).status_code == code
        assert review(other, request, "reject", comment="확인").status_code == code
    assert review(guard, request, **period(0, 7)).status_code == 422
    assert last(mine)["state"] == "review"  # 거부된 승인은 남지 않는다
    done = review(guard, request, **period(0, 1))
    assert done.status_code == 200, done.text
    assert review(guard, request).status_code == 409
    done = last(mine)
    assert done["decided_by"] == "정보안"
    assert (done["since"], done["through"]) == tuple(period(0, 1).values())
    assert (done["state"], done["end_on"]) == ("active", period(0, 6)["end_on"])


def test_반려하면_뒤로_넘기지_않고_이유를_보인다(world):
    mine, first, second = hire(), hire("박결재"), hire("최결재")
    request = ask(mine, [first, second], world["가림"]).json()
    assert decide(first, request, "reject", comment=" ").status_code == 422
    assert decide(first, request, "reject", comment="사유 부족").status_code == 200
    done = last(mine)
    assert (done["state"], done["comment"]) == ("rejected", "사유 부족")
    assert steps_of(done) == [("박결재", "rejected"), ("최결재", "waiting")]
    assert received(second) == []
    assert decide(second, request).status_code == 409


def test_관리자가_반려하면_이유를_보인다(world):
    mine, boss = hire(), hire("박결재")
    guard = hire("정보안", role="security_admin")
    request = ask(mine, [boss], world["가림"]).json()
    early = review(guard, request, "reject", comment="사유 부족")
    assert early.status_code == 409
    decide(boss, request)
    assert review(guard, request, "reject", comment=" ").status_code == 422
    done = review(guard, request, "reject", comment="사유 부족")
    assert done.status_code == 200, done.text
    done = last(mine)
    assert (done["state"], done["comment"]) == ("rejected", "사유 부족")
    assert done["decided_by"] == "정보안"
    assert steps_of(done) == [("박결재", "approved")]  # 결재한 기록은 그대로 둔다
    assert review(guard, request).status_code == 409
    assert review(guard, {"id": 2**62}).status_code == 404


def test_일하지_않는_직원은_결재자가_될_수_없다(world):
    mine, gone = hire(), hire()
    with connect() as conn:
        conn.execute(
            "UPDATE login_accounts SET is_active = false WHERE id = %s", (gone.number,)
        )
    assert ask(mine, [], world["가림"]).status_code == 422
    assert ask(mine, [gone], world["가림"]).status_code == 409
    assert ask(mine, [2**62], world["가림"]).status_code == 409


def test_자리에_없는_사람은_건너뛰고_대신하는_사람이_최종_승인한다(world):
    mine, first, away, second, last_one = (
        hire(name) for name in ("김직원", "검토자", "연가자", "협조자", "대결자")
    )
    path = [(first, "검토"), (away, "연가"), (second, "협조"), (last_one, "대결")]
    request = ask(mine, path, world["가림"]).json()
    away_step = request["steps"][1]
    assert (away_step["kind"], away_step["absence"]) == ("공석", "연가")
    assert steps_of(request) == [
        ("검토자", "pending"),
        ("연가자", "absent"),
        ("협조자", "waiting"),
        ("대결자", "waiting"),
    ]
    decide(first, request)
    assert received(away) == []
    assert decide(away, request).status_code == 409
    assert not received(second)[0]["is_final"]
    decide(second, request)
    assert received(last_one)[0]["is_final"]
    assert decide(last_one, request).json()["state"] == "review"
    # 자리에 없는 사람은 맨 뒤에 적어도 된다
    path = [(last_one, "전대결"), (away, "출장")]
    request = ask(hire(), path, world["가림"]).json()
    assert allow(last_one, request).json()["state"] == "active"


def test_최종_승인하는_사람은_한_명이고_마지막에_처리한다(world):
    mine, a, b = hire(), hire(), hire()
    for path in (
        [(a, "검토")],
        [(a, "연가")],
        [(a, "결재"), (b, "전결")],
        [(a, "전결"), (b, "협조")],
        [(a, "검토"), (a, "결재")],
        [(a, "기안")],
        [(a, "공석"), (b, "결재")],
        [(mine, "검토"), (a, "결재")],
    ):
        assert ask(mine, path, world["가림"]).status_code == 422, path
    for kind in ("결재", "전결", "대결", "전대결"):
        request = ask(mine, [(a, kind)], world["가림"])
        assert request.status_code == 201, kind
        decide(a, request.json(), "reject", comment="확인")


def test_1인_결재는_바로_보안_관리자에게_넘어간다(world):
    mine, other = hire(), hire()
    done = ask(mine, [(other, "출장"), (mine, "전결")], world["가림"], end=2)
    assert done.status_code == 201, done.text
    done = done.json()
    assert done["is_solo"] and done["state"] == "review"
    done = review(root, done).json()
    assert done["state"] == "active"
    assert (done["since"], done["through"]) == tuple(period(0, 2).values())
    assert (
        ask(mine, [mine], world["위험"]).status_code == 409
    )  # 위험한 것은 그대로 막는다
    [found] = [r for r in root.get(ALL).json() if r["id"] == done["id"]]
    assert found["is_solo"]
    assert stop(root, done).json()["state"] == "ended"
    # 다른 사람의 검토를 거치면 본인 차례가 왔을 때 처리한다
    request = ask(mine, [other, mine], world["가림"]).json()
    assert (request["state"], request["is_solo"]) == ("pending", False)
    decide(other, request)
    assert decide(mine, request).json()["state"] == "review"


def test_가까운_윗사람을_먼저_넣어_두고_이름과_팀으로_찾는다(world, teams):
    top, team, tag = teams
    mine = hire(team=team, position="팀원")
    hire("옆자리", team=team, position="팀원")
    assert mine.get(MINE).json()["suggested"] is None
    head = hire(f"본부장{tag}", team=top, position="본부장")
    assert mine.get(MINE).json()["suggested"]["id"] == head.number
    chief = hire(f"팀장{tag}", team=team, position="팀장")
    assert mine.get(MINE).json()["suggested"] == {
        "id": chief.number,
        "name": f"팀장{tag}",
        "team": f"팀-{tag}",
        "position": "팀장",
    }
    assert chief.get(MINE).json()["suggested"]["id"] == head.number

    def find(browser, q="", **team):
        path = "/auth/me/security-exceptions/approvers"
        params = {"app": "console", "q": q, **team}
        found = browser.get(path, params=params).json()
        return [person["name"] for person in found]

    assert find(mine, f"본부-{tag}") == [f"본부장{tag}"]
    assert find(mine, f"팀-{tag}") == [f"팀장{tag}", "김직원", "옆자리"]
    assert find(mine, team_id=top) == [f"본부장{tag}"]
    path = "/auth/me/security-exceptions/{}?app=console"
    assert mine.get(path.format("approvers")).status_code == 422
    found = {t["id"]: t["parent_id"] for t in mine.get(path.format("teams")).json()}
    assert (found[top], found[team]) == (None, top)
    assert mine.get(MINE).json()["me"]["id"] == mine.number


def test_결재경로를_그룹으로_저장해_다시_쓴다(world):
    mine, first, last_one = hire(), hire("박검토"), hire("최결재")
    path = "/auth/me/security-exceptions/groups{}?app=console"
    body = {"name": " 제안서 ", "path": path_of([first, last_one])}
    assert mine.post(path.format(""), json=body).status_code == 201
    assert mine.post(path.format(""), json=body).status_code == 409  # 같은 이름
    wrong = {"name": "a", "path": path_of([(first, "검토")])}
    assert mine.post(path.format(""), json=wrong).status_code == 422
    wrong = {"name": "a", "path": path_of([2**62])}
    assert mine.post(path.format(""), json=wrong).status_code == 409
    [group] = mine.get(path.format("")).json()
    assert group["name"] == "제안서" and group["missing"] == []
    steps = [(s["id"], s["kind"]) for s in group["steps"]]
    assert steps == [(first.number, "검토"), (last_one.number, "결재")]
    with connect() as conn:
        conn.execute(
            "UPDATE login_accounts SET is_active = false WHERE id = %s", (first.number,)
        )
    [group] = mine.get(path.format("")).json()
    assert [s["name"] for s in group["steps"]] == ["최결재"]
    assert group["missing"] == ["박검토"]
    # 남의 그룹은 보거나 지우지 못한다
    assert last_one.get(path.format("")).json() == []
    one = path.format(f"/{group['id']}")
    assert last_one.delete(one).status_code == 404
    assert mine.delete(one).status_code == 204
    assert mine.get(path.format("")).json() == []


def test_같은_대상은_끝난_뒤에_다시_신청한다(world):
    mine, boss = hire(), hire()
    request = ask(mine, [boss], world["가림"], world["막음"]).json()
    again = ask(mine, [boss], world["막음"], world["가림"])
    assert again.status_code == 409 and "막음" in again.json()["detail"]
    decide(boss, request)
    assert ask(mine, [boss], world["가림"]).status_code == 409  # 관리자를 기다린다
    review(root, request)
    assert ask(mine, [boss], world["가림"]).status_code == 409  # 적용 중이다
    assert stop(root, request).json()["state"] == "ended"
    assert ask(mine, [boss], world["가림"]).status_code == 201


def test_기간은_오늘부터_30일까지_자유롭게_고른다(world):
    mine, boss = hire(), hire()
    item = world["가림"]
    for start, end in ((-1, 3), (0, 30), (3, 2)):
        refused = ask(mine, [boss], item, start=start, end=end)
        assert refused.status_code == 422, (start, end)
    request = ask(mine, [boss], item, start=2, end=31)
    assert request.status_code == 201, request.text
    request = request.json()
    assert allow(boss, request, **period(1, 5)).status_code == 422
    done = review(root, request, **period(3, 9)).json()
    assert (done["state"], done["since"]) == ("scheduled", period(3)["start_on"])
    assert ask(mine, [boss], item).status_code == 409  # 시작을 기다리는 중이다
    assert stop(root, request).json()["state"] == "ended"


def test_시작일이_지난_뒤_승인하면_오늘부터_허용한다(world):
    mine, boss = hire(), hire()

    def ask_before(days, is_decided=False):
        request = ask(mine, [boss], world["가림"], end=4).json()
        if is_decided:
            decide(boss, request)
        with connect() as conn:
            conn.execute(
                "UPDATE security_exceptions SET start_on = start_on - %s,"
                " end_on = end_on - %s WHERE id = %s",
                (days, days, request["id"]),
            )
        return request

    request = ask_before(2)
    done = allow(boss, request).json()
    assert (done["since"], done["through"]) == tuple(period(0, 2).values())
    stop(root, request)
    request = ask_before(5)
    assert received(boss)[0]["is_expired"]
    assert decide(boss, request).status_code == 409
    assert decide(boss, request, "reject", comment="기간 지남").status_code == 200
    request = ask_before(5, is_decided=True)  # 관리자를 기다리다 지났다
    assert review(root, request).status_code == 409
    assert review(root, request, "reject", comment="기간 지남").status_code == 200


def test_마지막_날이_지나면_저절로_끝난다(world):
    mine, boss = hire(), hire()
    request = ask(mine, [boss], world["가림"]).json()
    assert allow(boss, request, **period(0, 2)).json()["state"] == "active"
    with connect() as conn:
        conn.execute(
            "UPDATE security_exceptions SET since = since - 3, through = through - 3"
            " WHERE id = %s",
            (request["id"],),
        )
    assert last(mine)["state"] == "ended"
    assert ask(mine, [boss], world["가림"]).status_code == 201


def test_막거나_가리는_것_가운데_위험하지_않은_것만_신청한다(world, monkeypatch):
    monkeypatch.setattr(gateway, "PII_URL", "")
    mine, boss = hire(), hire()
    data = mine.get(MINE).json()
    offered = {item["id"] for item in data["items"]}
    # 가드레일로 골라도 신청할 수 있는 대상만 들어간다. 기록만 하는 것은 보이지 않는다
    [rail] = [r for r in data["guardrails"] if world["가림"] in r["item_ids"]]
    assert set(rail["item_ids"]) == {world["가림"], world["막음"]}
    assert [name.split("-")[0] for name in rail["refused"]] == ["위험"]
    assert offered & set(world.values()) == {world["가림"], world["막음"]}
    for name in ("기록만", "위험", "안담음"):
        assert ask(mine, [boss], world[name]).status_code == 409, name
    with connect() as conn:
        built_in = dict(
            conn.execute(
                "SELECT built_in, id FROM guardrail_items WHERE built_in IS NOT NULL"
            ).fetchall()
        )
    for kind in ("rrn", "passport", "license", "card", "password", "key"):
        assert built_in[kind] not in offered, kind
    assert built_in["phone"] in offered
    assert ask(mine, [boss], world["가림"], world["위험"]).status_code == 409
    assert ask(mine, [boss]).status_code == 422
    assert ask(mine, [boss], world["가림"], reason=" ").status_code == 422


def test_그사이_위험한_대상이_되거나_지워지면_승인하지_못한다(world):
    mine, boss = hire(), hire()
    first = ask(mine, [boss], world["가림"]).json()
    second = ask(mine, [boss], world["막음"]).json()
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
        assert decide(boss, request).status_code == 409
        assert decide(boss, request, "reject", comment="대상 변경").status_code == 200


def test_취소는_본인이_기다리는_동안만_한다(world):
    mine, boss = hire(), hire()
    request = ask(mine, [boss], world["가림"]).json()
    path = f"/auth/me/security-exceptions/{request['id']}?app=console"
    assert boss.delete(path).status_code == 409
    assert mine.delete(path).status_code == 204
    assert mine.delete(path).status_code == 409
    assert received(boss) == []
    assert decide(boss, request).status_code == 409
    # 결재가 끝나도 관리자가 승인하기 전에는 취소한다
    request = ask(mine, [boss], world["가림"]).json()
    decide(boss, request)
    path = f"/auth/me/security-exceptions/{request['id']}?app=console"
    assert mine.delete(path).status_code == 204
    assert last(mine)["state"] == "canceled"
    assert review(root, request).status_code == 409


def test_보안_관리자는_모두_보고_일찍_끝낸다(world):
    mine, boss = hire(), hire("박결재")
    guard, auditor = hire("정보안", role="security_admin"), hire(role="auditor")
    request = ask(mine, [boss], world["가림"]).json()
    for browser in (guard, auditor):
        found = [r for r in browser.get(ALL).json() if r["id"] == request["id"]]
        assert steps_of(found[0]) == [("박결재", "pending")]
    assert mine.get(ALL).status_code == 401
    assert stop(guard, request).status_code == 409  # 아직 허용되지 않았다
    decide(boss, request)
    assert stop(guard, request).status_code == 409
    review(guard, request)
    assert stop(auditor, request).status_code == 403
    assert stop(guard, request).json()["stopped_by"] == "정보안"
    assert stop(guard, request).status_code == 409
    assert stop(root, {"id": 2**62}).status_code == 404


def test_동시에_승인하거나_신청해도_한_번만_된다(world):
    mine, boss = hire(), hire()

    def times(action):
        with ThreadPoolExecutor(4) as pool:
            return sorted(pool.map(lambda _: action().status_code, range(4)))

    assert times(lambda: ask(mine, [boss], world["가림"])) == [201, 409, 409, 409]
    request = last(mine)
    assert times(lambda: decide(boss, request)) == [200, 409, 409, 409]
    assert times(lambda: review(root, request)) == [200, 409, 409, 409]


@pytest.fixture
def internal_ai():
    """사내 AI를 등록하고, 끄는 함수를 돌려준다"""
    with connect() as conn:
        model = conn.execute(
            "INSERT INTO models (provider, name, input_price, cached_price,"
            " cache_write_price, output_price) VALUES ('local', %s, 0, 0, 0, 0)"
            " RETURNING id",
            (f"test-{uuid.uuid4().hex}",),
        ).fetchone()[0]
        conn.execute(
            "INSERT INTO model_aliases (alias, model_id) VALUES ('prism-local', %s)",
            (model,),
        )

    def turn_off():
        with connect() as conn:
            conn.execute("UPDATE models SET is_enabled = false WHERE id = %s", (model,))

    yield turn_off
    with connect() as conn:
        conn.execute("DELETE FROM model_aliases WHERE model_id = %s", (model,))
        conn.execute("DELETE FROM models WHERE id = %s", (model,))


def reviewing(world):
    """관리자 승인을 기다리는 신청 한 건"""
    boss = hire("박결재")
    request = ask(hire(), [boss], world["가림"]).json()
    return decide(boss, request).json()


def test_관리자가_보낼_곳을_고른다(world, internal_ai):
    inside, outside = reviewing(world), reviewing(world)
    assert inside["has_internal_ai"] and inside["sends_to"] is None
    done = review(root, inside, sends_to="internal")
    assert done.json()["sends_to"] == "internal", done.text
    assert done.json()["through"] == inside["end_on"]  # 신청한 기간 그대로
    done = review(root, outside, sends_to="external", **period(0, 1))
    assert done.json()["sends_to"] == "external", done.text
    assert done.json()["through"] == period(0, 1)["end_on"]


def test_사내_AI가_없으면_외부로만_승인한다(world, internal_ai):
    request = reviewing(world)
    internal_ai()  # 승인 창을 연 뒤에 사내 AI를 끈 경우
    refused = review(root, request, sends_to="internal")
    assert refused.status_code == 409 and "사내 AI" in refused.text
    [found] = [r for r in root.get(ALL).json() if r["id"] == request["id"]]
    assert found["state"] == "review" and not found["has_internal_ai"]
    assert review(root, request, sends_to="external").status_code == 200


def test_보낼_곳을_적지_않으면_승인하지_않는다(world):
    request = reviewing(world)
    path = f"{ALL}/{request['id']}/approve"
    start = period(0, 1)["start_on"]
    assert root.post(path).status_code == 422
    for body in (
        {},
        {"sends_to": "nowhere"},
        {"sends_to": "external", "start_on": start},
    ):
        assert root.post(path, json=body).status_code == 422


def test_전자결재를_쓰지_않으면_바로_보안_관리자에게_간다(world):
    mine = hire()
    item = mine.get(MINE).json()["items"][0]["id"]
    assert ask(mine, [], item).status_code == 422
    with connect() as conn:
        conn.execute("UPDATE company_policy SET approves_exception = false")
    try:
        assert ask(mine, [], item).status_code == 201
        assert last(mine)["steps"] == [] and last(mine)["state"] == "review"
    finally:
        with connect() as conn:
            conn.execute("UPDATE company_policy SET approves_exception = true")
