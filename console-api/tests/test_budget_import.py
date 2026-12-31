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
    assert preview.json()[0]["message"] == "조직 전체 예산 안 정함 → $2,000"
    assert "→ $99.5" in preview.json()[2]["message"]
    assert saved(ids) == before  # 미리 보기는 아무것도 바꾸지 않는다
    assert statuses(send(mark, file)) == ["changed"] * 3
    own = before["회사"][1]  # 회사와 본부의 직속 예산은 그대로다
    assert saved(ids) == {"회사": (2000, own), "본부": (400, own), "팀": (None, 99.5)}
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


def log_in(mark, team, role):
    """역할을 준 직원으로 로그인한 브라우저"""
    token = uuid.uuid4().hex
    with connect() as conn:
        account = conn.execute(
            "INSERT INTO login_accounts (employee_no, name) VALUES (%s, '시험')"
            " RETURNING id",
            (mark,),
        ).fetchone()[0]
        conn.execute(
            "INSERT INTO console_roles VALUES (%s, %s, %s)", (account, team, role)
        )
        conn.execute(
            "INSERT INTO login_sessions"
            " VALUES (%s, %s, 'console', now() + interval '1 hour')",
            (token_hash(token), account),
        )
    return TestClient(app, cookies={COOKIES["console"]: token})


def test_예산_관리자는_맡은_조직의_아래만_올린다(org):
    mark, ids = org
    root.put(f"/teams/{ids['본부']}/org-budget", json={"org_budget_usd": 400})
    client = log_in(mark, ids["본부"], "budget_manager")
    # 맡은 조직의 예산은 그대로면 함께 적혀 있어도 된다
    file = [("본부", "400"), ("팀", "70")]
    assert statuses(send(mark, file, client=client)) == ["same", "changed"]
    assert saved(ids)["팀"][1] == 70
    for name in ("본부", "회사"):
        assert statuses(send(mark, [(name, "900")], "/preview", client)) == ["error"]
        assert send(mark, [(name, "900")], client=client).status_code == 409
    # 볼 수 없는 조직은 없는 조직과 똑같이 답한다
    hidden = send(mark, [("회사", "1"), ("없음", "1")], "/preview", client).json()
    assert hidden[0]["message"] == hidden[1]["message"]


@pytest.mark.parametrize(
    ("team", "role"), [("팀", "budget_manager"), ("회사", "developer")]
)
def test_바꿀_조직이_없거나_예산_관리자가_아니면_막는다(org, team, role):
    mark, ids = org
    client = log_in(mark, ids[team], role)
    for path in ("", "/preview"):
        assert send(mark, [("팀", "1")], path, client).status_code == 403
