"""예산 올리기를 실제 DB로 테스트한다. 만든 것은 끝날 때 지운다."""

import os
import uuid

import pytest
from fastapi.testclient import TestClient

from app.auth import COOKIES, token_hash
from app.db import connect
from app.main import app

root = TestClient(app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"})


@pytest.fixture
def org():
    """회사 아래 본부, 본부 아래 팀. 이름 앞의 글자와 조직 번호를 준다."""
    mark = f"test-{uuid.uuid4().hex[:8]}"
    ids: dict[str, int] = {}
    with connect() as conn:
        for name, parent in (("회사", None), ("본부", "회사"), ("팀", "본부")):
            ids[name] = conn.execute(
                "INSERT INTO teams (name, parent_id) VALUES (%s, %s) RETURNING id",
                (mark + name, ids.get(parent)),
            ).fetchone()[0]
    yield mark, ids
    with connect() as conn:
        conn.execute("DELETE FROM login_accounts WHERE employee_no = %s", (mark,))
        for team in reversed(ids.values()):
            conn.execute("DELETE FROM teams WHERE id = %s", (team,))
        conn.execute("DELETE FROM admin_actions WHERE details LIKE %s", (f"%{mark}%",))


def send(mark, budgets, path="", client=root):
    rows = [{"name": mark + name, "budget": budget} for name, budget in budgets]
    return client.post(f"/budgets/import{path}", json={"rows": rows})


def statuses(response):
    assert response.status_code == 200, response.text
    return [result["status"] for result in response.json()]


def saved(ids):
    teams = {team["id"]: team for team in root.get("/teams").json()}
    with connect() as conn:
        orgs = dict(
            conn.execute(
                "SELECT id, org_budget_usd FROM teams WHERE id = ANY(%s)",
                (list(ids.values()),),
            ).fetchall()
        )
    return {
        name: (orgs[team], float(teams[team]["monthly_budget_usd"]))
        for name, team in ids.items()
    }


def test_본부는_조직_전체_예산을_팀은_팀_예산을_바꾼다(org):
    mark, ids = org
    before = saved(ids)
    file = [("회사", "$2,000"), ("본부", "400"), ("팀", "99.5")]
    preview = send(mark, file, "/preview")
    assert statuses(preview) == ["changed"] * 3
    assert preview.json()[0]["message"] == (
        "조직 전체 예산 안 정함 → $2,000, 직속 $1,600, 이제 파일로만 변경"
    )
    assert "→ $99.5" in preview.json()[2]["message"]
    assert saved(ids) == before  # 미리 보기는 아무것도 바꾸지 않는다
    assert statuses(send(mark, file)) == ["changed"] * 3
    # 직속 예산은 받은 예산에서 아래 조직에 준 것을 뺀 나머지다
    assert saved(ids) == {
        "회사": (2000, 1600),
        "본부": (400, 300.5),
        "팀": (None, 99.5),
    }
    # 다시 올리거나 금액을 비우면 그대로 둔다
    assert statuses(send(mark, file)) == ["same"] * 3
    assert statuses(send(mark, [("회사", "")])) == ["same"]
    assert saved(ids)["회사"][0] == 2000


@pytest.mark.parametrize(
    "budget", ["사백", "₩400", "400원", "-1", "1,00", "1000001", "1e3", "NaN"]
)
def test_금액을_읽을_수_없으면_아무것도_바꾸지_않는다(org, budget):
    mark, ids = org
    before = saved(ids)
    file = [("팀", "10"), ("본부", budget)]
    assert statuses(send(mark, file, "/preview")) == ["changed", "error"]
    assert send(mark, file).status_code == 409
    assert saved(ids) == before


def test_없는_조직과_두_번_적은_조직은_거부한다(org):
    mark, _ = org
    file = [("없는팀", "1"), ("팀", "1"), ("팀", "2")]
    assert statuses(send(mark, file, "/preview")) == ["error"] * 3


def test_받은_예산은_전체_관리자도_손으로_바꿀_수_없다(org, set_rules):
    mark, ids = org
    set_rules(can_edit_budget=True)
    limits, total = f"/teams/{ids['팀']}/limits", f"/teams/{ids['본부']}/org-budget"
    assert root.patch(limits, json={"monthly_budget_usd": "60"}).is_success
    assert root.put(total, json={"org_budget_usd": 400}).is_success
    # 고정하면 올리기 전에도 잠긴다
    set_rules()
    assert root.patch(limits, json={"monthly_budget_usd": "70"}).status_code == 409
    # 금액이 그대로여도 올린 것으로 센다
    file = [("본부", "400"), ("팀", "60")]
    assert statuses(send(mark, file)) == ["changed"] * 2
    assert statuses(send(mark, file)) == ["same"] * 2
    assert root.patch(limits, json={"monthly_budget_usd": "70"}).status_code == 409
    assert root.put(total, json={"org_budget_usd": None}).status_code == 409
    direct = f"/teams/{ids['본부']}/limits"
    assert root.patch(direct, json={"monthly_budget_usd": "1"}).status_code == 409
    assert saved(ids)["본부"] == (400, 340)
    # 금액이 아닌 설정은 바꿀 수 있고, 파일에 없던 조직의 예산도 고정이다
    changed = root.patch(limits, json={"on_limit": "notify"}).json()
    assert changed["on_limit"] == "notify" and changed["budget_synced_at"]
    free = f"/teams/{ids['회사']}/org-budget"
    assert root.put(free, json={"org_budget_usd": 900}).status_code == 409


def test_아래_조직만_올려도_본부의_직속_예산을_다시_계산한다(org):
    mark, ids = org
    send(mark, [("본부", "400"), ("팀", "60")])
    assert statuses(send(mark, [("팀", "150")])) == ["changed"]
    assert saved(ids)["본부"] == (400, 250)
    # 본부가 받은 금액보다 아래에 많이 주면 거부한다
    for file in ([("팀", "401")], [("팀", "401"), ("본부", "400")]):
        response = send(mark, file, "/preview").json()
        assert "error" in [result["status"] for result in response]
        assert "합계가 $1 많음" in str(response)
        assert send(mark, file).status_code == 409
    assert saved(ids)["팀"] == (None, 150)


def test_조직_코드로_먼저_찾는다(org):
    mark, ids = org
    with connect() as conn:
        conn.execute("UPDATE teams SET code = %s WHERE id = %s", (mark, ids["팀"]))
    rows = [{"code": mark, "name": "옛날 이름", "budget": "7"}]
    [result] = root.post("/budgets/import", json={"rows": rows}).json()
    assert (result["name"], result["status"]) == (f"{mark}팀", "changed")
    assert saved(ids)["팀"] == (None, 7)
    rows = [{"code": "없는코드", "name": f"{mark}팀", "budget": "7"}]
    [result] = root.post("/budgets/import/preview", json={"rows": rows}).json()
    assert result["status"] == "error"


def test_없어진_조직의_예산은_본부의_직속_예산으로_돌아온다(org):
    mark, ids = org
    send(mark, [("본부", "400"), ("팀", "60")])
    with connect() as conn:
        conn.execute("UPDATE teams SET closed_at = now() WHERE id = %s", (ids["팀"],))
    result = send(mark, [("본부", "400")]).json()
    assert result[1]["message"] == "없어진 조직, $60 → $0"
    assert saved(ids)["본부"] == (400, 400)
    assert saved(ids)["팀"] == (None, 0)


def log_in(mark, teams, role):
    """역할을 준 직원으로 로그인한 브라우저"""
    token = uuid.uuid4().hex
    with connect() as conn:
        account = conn.execute(
            "INSERT INTO login_accounts (employee_no, name) VALUES (%s, '시험')"
            " RETURNING id",
            (mark,),
        ).fetchone()[0]
        for team in teams:
            conn.execute(
                "INSERT INTO console_roles VALUES (%s, %s, %s)", (account, team, role)
            )
        conn.execute(
            "INSERT INTO login_sessions"
            " VALUES (%s, %s, 'console', now() + interval '1 hour')",
            (token_hash(token), account),
        )
    return TestClient(app, cookies={COOKIES["console"]: token})


@pytest.mark.parametrize(
    ("role", "is_whole", "status"),
    [
        ("budget_manager", True, 200),
        ("budget_manager", False, 403),  # 본부장이 파일로 잠금을 피해 가지 못하게 한다
        ("developer", True, 403),
    ],
)
def test_회사_전체를_맡은_예산_관리자만_올린다(org, role, is_whole, status):
    mark, ids = org
    # 맨 위 조직이 둘이면, 하나만 맡아서는 회사 전체가 아니다
    ids["다른 회사"] = root.post("/teams", json={"name": f"{mark}다른"}).json()["id"]
    tops = [t["id"] for t in root.get("/teams").json() if t["parent_id"] is None]
    client = log_in(mark, tops if is_whole else [ids["회사"], ids["본부"]], role)
    for path in ("/preview", ""):
        assert send(mark, [("팀", "1")], path, client).status_code == status
