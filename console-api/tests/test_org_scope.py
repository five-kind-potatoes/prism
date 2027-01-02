"""전사 정책의 이동 범위. 회사 > 본부 둘 > 실 > 팀"""

import os
import uuid
from itertools import pairwise

import pytest
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app
from app.org_scope import Tree

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)
# (이름, 위 조직, 직속 예산, 조직 전체 예산)
ORGS = [
    ("회사", None, 100, 1000),
    ("개발본부", "회사", 50, 500),
    ("영업본부", "회사", 50, 400),
    ("플랫폼실", "개발본부", 50, 250),
    ("연구실", "개발본부", 50, 200),
    ("가팀", "플랫폼실", 100, None),
    ("나팀", "플랫폼실", 100, None),
    ("다팀", "연구실", 150, None),
    ("라팀", "영업본부", 350, None),
]


@pytest.fixture
def orgs(request):
    """연동한 조직. 다른 시험의 조직은 잠시 치울 수 없어 맨 위 조직이 여럿일 수 있다"""
    mark, ids = uuid.uuid4().hex[:8], {}
    with connect() as conn:
        for name, parent, own, total in ORGS:
            ids[name] = conn.execute(
                "INSERT INTO teams (name, code, parent_id, synced_parent_id,"
                " monthly_budget_usd, synced_monthly_usd, org_budget_usd,"
                " synced_org_usd, budget_synced_at, hr_synced_at)"
                " VALUES (%(n)s, %(n)s, %(p)s, %(p)s, %(o)s, %(o)s, %(t)s, %(t)s,"
                " now(), now()) RETURNING id",
                {"n": f"{mark}{name}", "p": ids.get(parent), "o": own, "t": total},
            ).fetchone()[0]
    yield ids
    with connect() as conn:
        made = (list(ids.values()),)
        conn.execute("UPDATE teams SET parent_id = NULL WHERE id = ANY(%s)", made)
        conn.execute("DELETE FROM teams WHERE id = ANY(%s)", made)
        conn.execute("DELETE FROM policy_changes WHERE policy = '전사 정책'")


def rows(ids):
    return {t["id"]: t for t in client.get("/teams").json() if t["id"] in ids.values()}


def budget(ids, name):
    team = rows(ids)[ids[name]]
    total = team["org_budget_usd"]
    return float(team["monthly_budget_usd"]), total and float(total)


def move(ids, one, other, amount=30, code=204):
    body = {"to_id": ids[other], "amount_usd": amount, "reason": "행사"}
    response = client.post(f"/teams/{ids[one]}/budget-moves", json=body)
    assert response.status_code == code, response.text


def targets(ids, name):
    names = {id_: name for name, id_ in ids.items()}
    found = client.get(f"/teams/{ids[name]}/budget-moves").json()
    return {names[t["id"]] for t in found if t["id"] in names}


def parents(ids, name):
    names = {id_: name for name, id_ in ids.items()}
    return {
        names[x] for x in client.get(f"/teams/{ids[name]}/parents").json() if x in names
    }


def put_under(ids, name, parent):
    body = {"parent_id": ids[parent], "reason": "개편"}
    return client.put(f"/teams/{ids[name]}/parent", json=body).status_code


def test_이동_범위는_조직도를_따른다(orgs, set_rules):
    everyone = set(orgs)
    set_rules()
    assert targets(orgs, "가팀") == set()
    set_rules(budget_move=1)
    assert targets(orgs, "가팀") == {"나팀", "플랫폼실"}
    assert targets(orgs, "회사") == set()
    set_rules(budget_move=2)
    assert targets(orgs, "가팀") == {"나팀", "플랫폼실", "연구실", "다팀", "개발본부"}
    assert targets(orgs, "라팀") == {"영업본부"}
    set_rules(budget_move=99)
    assert targets(orgs, "가팀") == everyone - {"가팀"}


def test_정한_조직의_합계는_그대로다(orgs, set_rules):
    set_rules(budget_move=2)
    move(orgs, "가팀", "다팀")
    assert budget(orgs, "가팀") == (70, None) and budget(orgs, "다팀") == (180, None)
    assert budget(orgs, "플랫폼실") == (50, 220)
    assert budget(orgs, "연구실") == (50, 230)
    assert budget(orgs, "개발본부") == (50, 500)
    move(orgs, "가팀", "라팀", code=409)
    move(orgs, "가팀", "다팀", 71, code=409)
    limits = f"/teams/{orgs['가팀']}/limits"
    assert client.patch(limits, json={"monthly_budget_usd": 1}).status_code == 409
    edits = [
        e
        for e in client.get("/company-policy").json()["edits"]
        if e["team_id"] in orgs.values()
    ]
    assert len(edits) == 4 and {e["reason"] for e in edits} == {"행사"}
    actions = client.get("/admin-actions").json()
    assert "이동 금액" in str(actions) and "받는 조직" in str(actions)

    # 본부 직속에서 다른 본부로 보내면 두 본부의 합계만 달라진다
    set_rules(budget_move=99)
    move(orgs, "개발본부", "라팀", 20)
    assert budget(orgs, "개발본부") == (30, 480) and budget(orgs, "영업본부") == (
        50,
        420,
    )
    assert budget(orgs, "회사") == (100, 1000)

    # 한쪽만 되돌리면 합계가 어긋나 모두 되돌린다
    undo = {"kind": "budget", "reason": "취소"}
    path = f"/teams/{orgs['가팀']}/restore"
    assert client.post(path, json=undo).status_code == 204
    for name, _, own, total in ORGS:
        assert budget(orgs, name) == (own, total)


def test_예산을_다시_올려도_이동한_만큼은_지킨다(orgs, set_rules):
    names = {name: rows(orgs)[id_]["name"] for name, id_ in orgs.items()}
    set_rules(budget_move=2)
    move(orgs, "가팀", "나팀")

    def send(amount):
        file = [{"name": names["가팀"], "budget": str(amount)}]
        return client.post("/budgets/import", json={"rows": file})

    done = send(120)
    assert done.status_code == 200 and "이동 금액 유지" in done.json()[0]["message"]
    assert budget(orgs, "가팀") == (90, None) and budget(orgs, "나팀") == (130, None)
    assert budget(orgs, "플랫폼실") == (30, 250)
    assert send(20).status_code == 409


def test_이동한_조직에_팀이_생겨도_합계가_맞는다(orgs, set_rules):
    set_rules(budget_move=2)
    move(orgs, "가팀", "나팀")
    names = {name: rows(orgs)[id_]["name"] for name, id_ in orgs.items()}
    new = f"{names['가팀']}1"
    chart = [{"code": new, "name": new, "parent": names["가팀"]}]
    assert client.post("/teams/import", json={"rows": chart}).status_code == 200
    with connect() as conn:
        find = "SELECT id FROM teams WHERE name = %s"
        orgs["새 팀"] = conn.execute(find, (new,)).fetchone()[0]
    file = [{"name": names["가팀"], "budget": "100"}, {"name": new, "budget": "60"}]
    done = client.post("/budgets/import", json={"rows": file})
    assert done.status_code == 200, done.text
    assert budget(orgs, "새 팀") == (60, None) and budget(orgs, "가팀") == (10, 70)
    assert budget(orgs, "플랫폼실") == (50, 250)


def test_연동_전_조직과는_옮기지_않는다(orgs, set_rules):
    set_rules(budget_move=99)
    with connect() as conn:
        conn.execute(
            "UPDATE teams SET budget_synced_at = NULL WHERE id = %s", (orgs["나팀"],)
        )
    move(orgs, "가팀", "나팀", code=409)
    assert "나팀" not in targets(orgs, "가팀")


def test_위_조직은_범위_안에서만_바꾼다(orgs, set_rules):
    set_rules()
    assert parents(orgs, "가팀") == set() and put_under(orgs, "가팀", "연구실") == 409
    set_rules(org_move=1)
    assert parents(orgs, "가팀") == {"플랫폼실", "나팀"}
    set_rules(org_move=2)
    inside = {"개발본부", "플랫폼실", "연구실", "나팀", "다팀"}
    assert parents(orgs, "가팀") == inside and parents(orgs, "개발본부") == set()
    assert put_under(orgs, "가팀", "영업본부") == 409
    assert put_under(orgs, "가팀", "연구실") == 200
    # 범위는 연동 값에서부터 재어, 옮긴 뒤에도 같다
    assert parents(orgs, "가팀") == inside
    set_rules(org_move=99)
    assert put_under(orgs, "가팀", "영업본부") == 200
    assert None in client.get(f"/teams/{orgs['가팀']}/parents").json()


def test_새_조직도에서_범위를_벗어나면_파일을_따른다(orgs, set_rules):
    set_rules(org_move=2)
    assert put_under(orgs, "가팀", "연구실") == 200
    codes = {name: rows(orgs)[id_]["code"] for name, id_ in orgs.items()}
    above = {name: parent for name, parent, _, _ in ORGS}

    def send():
        file = [
            {"code": codes[n], "name": codes[n], "parent": codes.get(p, "")}
            for n, p in above.items()
        ]
        response = client.post("/teams/import", json={"rows": file, "gone": []})
        assert response.status_code == 200, response.text
        return rows(orgs)[orgs["가팀"]]["parent_id"]

    assert send() == orgs["연구실"]
    above["가팀"] = "영업본부"
    assert send() == orgs["영업본부"]


def test_조직도에_있는_단계만_고른다():
    def scopes(*pairs):
        made = [
            {
                "id": id_,
                "parent_id": above,
                "name": str(id_),
                "monthly_budget_usd": 1,
                "org_budget_usd": None,
            }
            for id_, above in pairs
        ]
        return [choice.scope for choice in Tree(made).choices()]

    assert scopes((1, None)) == [99]
    assert scopes((1, None), (2, None)) == [99]
    assert scopes((1, None), (2, 1), (3, 1)) == [99]
    two = ((1, None), (2, 1), (3, 2), (4, 2))
    assert scopes(*two) == [1, 99]
    assert scopes(*two, (5, 3)) == [1, 2, 99]


def test_단계마다_보이는_묶음과_예가_규칙과_같다():
    # 깊이가 다른 본부 셋. 8은 본부 바로 아래, 12는 아래 조직이 없는 본부
    pairs = [(1, None), (2, 1), (3, 2), (4, 2), (5, 3), (6, 3), (7, 4), (8, 2)]
    pairs += [(9, 5), (10, 5), (11, 7), (12, 1), (13, 1), (14, 13)]
    row = {"monthly_budget_usd": 1, "org_budget_usd": None}
    tree = Tree([row | {"id": i, "parent_id": p, "name": str(i)} for i, p in pairs])
    choices = tree.choices()
    assert [c.scope for c in choices] == [1, 2, 3, 99]
    for choice in choices:
        sets = [{int(x) for x in (g.name, *g.members)} for g in choice.groups]
        for a, _ in pairs:
            for b, _ in pairs:
                shown = a != b and any({a, b} <= one for one in sets)
                assert shown == tree.allows(a, b, choice.scope), (choice.scope, a, b)
    for before, choice in pairwise([None, *choices]):
        example = choice.example
        one, other = int(example.one), int(example.other)
        assert tree.rows[one]["parent_id"] == tree.rows[other]["parent_id"]
        mine, yours = tree.inside(one), tree.inside(other)
        assert example.has_below == (len(mine) + len(yours) > 2)
        pairs = [(a, b) for a in mine for b in yours]
        assert all(tree.allows(a, b, choice.scope) for a, b in pairs)
        narrower = before.scope if before else 0
        assert not all(tree.allows(a, b, narrower) for a, b in pairs)
        for a, b in pairs:
            base = tree.rows[a]["parent_id"]
            assert tree.allows_parent(base, b, choice.scope)
    # 맨 아래 조직끼리, 한 층씩 위의 조직끼리, 본부끼리
    shown = [(c.example.one, c.example.other) for c in choices]
    assert shown == [("9", "10"), ("5", "6"), ("3", "4"), ("2", "13")]


def test_단계를_정한다(orgs, set_rules):
    set_rules(budget_move=2)
    now = client.get("/company-policy").json()
    keep = ("approves_budget", "approves_exception", "can_edit_budget", "can_edit_org")
    body = {k: now[k] for k in keep} | {"version": now["version"], "reason": "시험"}
    body |= {"org_move": 1, "items": {}, "blocked_aliases": [], "servers": {}}
    for wrong in (0, 101, "division"):
        sent = client.put("/company-policy", json=body | {"budget_move": wrong})
        assert sent.status_code == 422
    move(orgs, "가팀", "다팀")
    sent = client.put("/company-policy", json=body | {"budget_move": 1})
    assert sent.status_code == 200 and sent.json()["budget_move"] == 1
    # 좁히면 그 전에 옮긴 것이 돌아간다
    assert budget(orgs, "가팀") == (100, None)
    move(orgs, "가팀", "다팀", code=409)
    change = client.get("/policies/changes").json()[0]["summary"]
    assert change == "예산 수정(1단계 이동)"


def test_고정이면_금액도_이동도_위_조직도_못_바꾼다(orgs, set_rules):
    def refused():
        limits = f"/teams/{orgs['가팀']}/limits"
        body = {"monthly_budget_usd": 1, "reason": "시험"}
        return client.patch(limits, json=body).status_code == 409

    set_rules()
    move(orgs, "가팀", "나팀", code=409)
    team = rows(orgs)[orgs["가팀"]]
    assert team["is_budget_locked"] and not team["is_budget_movable"]
    assert refused() and team["is_parent_locked"]
    assert put_under(orgs, "가팀", "나팀") == 409
    # 모든 부서까지도 합계는 그대로이고, 전체 수정이면 금액도 고친다
    set_rules(budget_move=99)
    move(orgs, "가팀", "라팀")
    assert refused()
    set_rules(budget_move=100)
    move(orgs, "가팀", "라팀")
    assert not refused()
