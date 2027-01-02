"""정책 저장과 적용 순서를 실제 DB로 테스트한다. 테스트가 만든 것은 끝날 때 지운다."""

import os
import uuid

import pytest
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)


def only(name):
    """다른 자료와 겹치지 않는 이름"""
    return f"{name}-{uuid.uuid4().hex[:8]}"


@pytest.fixture
def made():
    """시험에서 만든 팀, 가드레일, 정책. 끝나면 지운다."""
    made = {"policies": [], "guardrails": [], "teams": []}
    with connect() as conn:
        last = conn.execute(
            "SELECT COALESCE(max(id), 0) FROM policy_changes"
        ).fetchone()[0]
    yield made
    with connect() as conn:
        for table, ids in made.items():
            conn.execute(
                f"DELETE FROM {table} WHERE id = ANY(%s)", (sorted(ids, reverse=True),)
            )
        conn.execute("DELETE FROM policy_changes WHERE id > %s", (last,))


@pytest.fixture
def new_team(made):
    def new_team(parent_id=None):
        with connect() as conn:
            row = conn.execute(
                "INSERT INTO teams (name, parent_id) VALUES (%s, %s) RETURNING id",
                (only("정책팀"), parent_id),
            ).fetchone()
        made["teams"].append(row[0])
        return row[0]

    return new_team


@pytest.fixture
def rail(made):
    row = client.post("/guardrails", json={"name": only("묶음")}).json()
    made["guardrails"].append(row["id"])
    return row["id"]


@pytest.fixture
def new(made):
    def new(is_on=False, **body):
        response = client.post("/policies", json={"name": only("정책")} | body)
        assert response.status_code == 201, response.text
        policy = response.json()
        made["policies"].append(policy["id"])
        return switch(policy, True).json() if is_on else policy

    return new


def switch(policy, is_on):
    return client.put(
        f"/policies/{policy['id']}/switch",
        json={"is_on": is_on, "version": policy["version"], "reason": "시험"},
    )


def save(policy, **change):
    body = {
        "name": policy["name"],
        "team_id": policy["team_id"],
        "is_first": policy["is_first"],
        "guard_mode": policy["guard_mode"],
        "guardrail_ids": [rail["id"] for rail in policy["guardrails"]],
        "alias_mode": policy["alias_mode"],
        "aliases": policy["aliases"],
        "version": policy["version"],
        "reason": "시험",
    }
    return client.put(f"/policies/{policy['id']}", json=body | change)


def one(policy_id):
    return next(p for p in client.get("/policies").json() if p["id"] == policy_id)


def base():
    return next(p for p in client.get("/policies").json() if p["is_base"])


def applied(team_id):
    rows = client.get("/policies/applied").json()
    return next(row for row in rows if row["team_id"] == team_id)


def test_base_policy_keeps_everything_on(new_team):
    policy = base()
    assert (policy["is_base"], policy["is_on"]) == (True, True)
    assert (policy["guard_mode"], policy["alias_mode"]) == ("all", "all")
    assert applied(new_team())["policy_ids"][-1] == policy["id"]
    assert switch(policy, False).status_code == 400
    assert save(policy, guard_mode="follow").status_code == 400
    gone = client.delete(f"/policies/{policy['id']}", params={"reason": "시험"})
    assert gone.status_code == 400


def test_order_of_policies(new, new_team, rail):
    head = new_team()
    team = new_team(head)
    other = new_team()
    default = base()["id"]
    chosen = {"guard_mode": "chosen", "guardrail_ids": [rail]}
    whole = new(True, **chosen, alias_mode="all")
    above = new(True, team_id=head, **chosen)
    mine = new(True, team_id=team, alias_mode="chosen", aliases=["prism-fast"])
    got = applied(team)
    assert got["policy_ids"] == [mine["id"], above["id"], whole["id"], default]
    # 팀 정책에서 정하지 않은 가드레일은 위 조직의 정책을 따른다
    assert got["guard_policy_id"] == above["id"]
    assert got["alias_policy_id"] == mine["id"]
    assert applied(other)["policy_ids"] == [whole["id"], default]

    first = save(whole, is_first=True)
    assert first.status_code == 200, first.text
    got = applied(team)
    assert got["policy_ids"] == [whole["id"], mine["id"], above["id"], default]
    assert got["guard_policy_id"] == got["alias_policy_id"] == whole["id"]


def test_one_policy_is_on_for_each_team(new, new_team):
    team, other = new_team(), new_team()
    first = new(True, team_id=team, alias_mode="all")
    second = new(team_id=team, alias_mode="all")
    assert second["is_on"] is False
    assert switch(second, True).json()["is_on"] is True
    assert one(first["id"])["is_on"] is False
    # 켜진 정책의 대상을 옮겨도 그 대상에 켜진 정책은 하나다
    third = new(True, team_id=other, alias_mode="all")
    assert save(third, team_id=team).status_code == 200
    assert one(second["id"])["is_on"] is False
    logs = client.get("/policies/changes").json()
    mine = [log["summary"] for log in logs if log["policy_id"] == second["id"]]
    assert mine == [f"끄기({third['name']} 켜짐)", "켜기", "새로 만듦"]


def test_changes_need_reason_and_latest_version(new, new_team, rail):
    policy = new(team_id=new_team(), alias_mode="chosen", aliases=["prism-fast"])
    assert save(policy).status_code == 400  # 바뀐 내용 없음
    assert save(policy, name=only("새"), reason=" ").status_code == 422
    saved = save(policy, guard_mode="chosen", guardrail_ids=[rail], aliases=[])
    assert saved.status_code == 422  # 직접 선택인데 고른 모델이 없다
    saved = save(policy, guard_mode="chosen", guardrail_ids=[rail], alias_mode="all")
    assert saved.status_code == 422  # 전체인데 고른 모델이 있다
    saved = save(policy, guard_mode="chosen", guardrail_ids=[rail])
    assert saved.status_code == 200
    assert save(policy, alias_mode="all", aliases=[]).status_code == 409
    assert switch(policy, True).status_code == 409
    log = client.get("/policies/changes", params={"limit": 1}).json()[0]
    assert log["summary"].startswith("가드레일(묶음-")
    assert log["reason"] == "시험"


@pytest.mark.parametrize(
    ("body", "code"),
    [
        ({"team_id": 1, "is_first": True}, 422),
        ({"guard_mode": "chosen"}, 422),
        ({"guard_mode": "chosen", "guardrail_ids": [2**40]}, 409),
        ({"alias_mode": "chosen", "aliases": ["없는-모델"]}, 409),
        ({"team_id": 2**40}, 409),
    ],
)
def test_refuse_wrong_policy(body, code):
    response = client.post("/policies", json={"name": only("정책")} | body)
    assert response.status_code == code


def test_refuse_to_delete_what_policy_uses(new, new_team, rail):
    team = new_team()
    policy = new(True, team_id=team, guard_mode="chosen", guardrail_ids=[rail])
    gone = client.delete(f"/guardrails/{rail}", params={"reason": "시험"})
    assert gone.status_code == 409 and policy["name"] in gone.json()["detail"]
    gone = client.delete(f"/teams/{team}")
    assert gone.status_code == 409 and "정책" in gone.json()["detail"]
    path = f"/policies/{policy['id']}"
    assert client.delete(path, params={"reason": "시험"}).status_code == 409
    switch(policy, False)
    assert client.delete(path).status_code == 422
    assert client.delete(path, params={"reason": "시험"}).status_code == 204
    assert client.get("/policies/changes").json()[0]["summary"] == "삭제"


def test_refuse_to_delete_alias_in_policy(new, new_team):
    alias = only("model")
    with connect() as conn:
        conn.execute(
            "INSERT INTO model_aliases (alias, model_id) SELECT %s, min(id) FROM models",
            (alias,),
        )
    policy = new(team_id=new_team(), alias_mode="chosen", aliases=[alias])
    gone = client.delete(f"/aliases/{alias}")
    assert gone.status_code == 409 and policy["name"] in gone.json()["detail"]
    assert save(policy, alias_mode="all", aliases=[]).status_code == 200
    assert client.delete(f"/aliases/{alias}").status_code == 204


def test_security_overview_counts_teams(new, new_team, rail):
    team = new_team()
    with connect() as conn:  # 회사 기준이 아니라 정책에서 고른 팀만 검사하는 항목
        item = conn.execute(
            "INSERT INTO guardrail_items (name, method, find_values)"
            " VALUES (%s, 'word', '{시험}') RETURNING id",
            (only("항목"),),
        ).fetchone()[0]
        conn.execute(
            "INSERT INTO guardrail_members VALUES (%s, %s, 1, 'block')", (rail, item)
        )

    def teams():
        rows = {r["name"]: r for r in client.get("/security").json()["guardrails"]}
        name = client.get("/guardrails").json()
        return rows[next(r["name"] for r in name if r["id"] == rail)]

    try:
        before = teams()
        assert before["teams"] == before["all_teams"]
        with connect() as conn:
            conn.execute(
                "INSERT INTO company_policy_items VALUES (%s, 'team')", (item,)
            )
        assert teams()["teams"] == 0
        new(True, team_id=team, guard_mode="chosen", guardrail_ids=[rail])
        assert teams()["teams"] == 1
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM policies WHERE team_id = %s", (team,))
            conn.execute("DELETE FROM guardrails WHERE id = %s", (rail,))
            conn.execute("DELETE FROM guardrail_items WHERE id = %s", (item,))


def test_action_log_names_policy(new, new_team):
    policy = new(True, team_id=new_team(), alias_mode="all")
    path = f"/policies/{policy['id']}/switch"
    actions = client.get("/admin-actions").json()
    log = next(a for a in actions if a["path"] == path)
    assert (log["category"], log["label"]) == ("정책", "정책 켜기")
    assert (log["target_kind"], log["target"]) == ("정책", policy["name"])


def test_list_keeps_dragged_order(new, new_team):
    first, second = new_team(), new_team()
    a, b, c = new(team_id=first), new(team_id=first), new(team_id=second)
    ids = [c["id"], b["id"], a["id"]]
    assert client.put("/policies/order", json={"ids": ids}).status_code == 204
    policies = client.get("/policies").json()
    assert [p["id"] for p in policies if p["id"] in ids] == ids
    # 전 직원 묶음이 맨 위이고 그 안에서 기본 정책이 맨 아래다
    whole = [p for p in policies if p["team_id"] is None]
    assert policies[: len(whole)] == whole
    assert whole[-1]["is_base"]
    # 순서만 바꾼 것은 저장 중인 다른 관리자를 막지 않는다
    assert one(a["id"])["version"] == a["version"]


@pytest.mark.usefixtures("free_edits")
def test_budget_is_shared_with_budget_page(new, new_team):
    team = new_team()
    policy = new(team_id=team)
    budget = {"monthly_budget_usd": "70", "on_limit": "notify"}
    saved = save(policy, budget=budget)
    assert saved.status_code == 200, saved.text
    found = next(t for t in client.get("/teams").json() if t["id"] == team)
    assert (float(found["monthly_budget_usd"]), found["on_limit"]) == (70, "notify")
    [change] = client.get("/policies/changes?limit=1").json()
    assert "→ $70)" in change["summary"]
    assert "예산 초과 시(알림만)" in change["summary"]
    assert change["reason"] == "시험"
    # 바뀐 것이 없으면 저장하지 않는다
    assert save(saved.json(), budget=budget).status_code == 400
    # 저비용 모델을 고르지 않으면 정책도 함께 저장하지 않는다
    wrong = save(saved.json(), name=only("새"), budget={"on_limit": "downgrade"})
    assert wrong.status_code == 422
    assert one(policy["id"])["name"] == policy["name"]


def mcp(policy, **change):
    fields = ("kind", "name", "team_id", "is_first", "guard_mode", "tool_mode")
    body = {name: policy[name] for name in fields} | {
        "tools": policy["tools"],
        "guardrail_ids": [rail["id"] for rail in policy["guardrails"]],
        "result_mode": policy["result_mode"],
        "result_guardrail_ids": [r["id"] for r in policy["result_guardrails"]],
        "version": policy["version"],
        "reason": "시험",
    }
    return client.put(f"/policies/{policy['id']}", json=body | change)


@pytest.fixture
def server():
    with connect() as conn:
        row = conn.execute(
            "INSERT INTO mcp_servers (name, display_name, url)"
            " VALUES (%s, '시험 서버', 'http://x') RETURNING id",
            (f"t-{uuid.uuid4().hex[:8]}",),
        ).fetchone()
    yield row[0]
    with connect() as conn:
        conn.execute("DELETE FROM mcp_servers WHERE id = %s", row)


def test_mcp_policy_is_apart_from_llm(new, new_team, rail, server):
    team = new_team()
    llm = new(True, team_id=team)
    policy = new(True, kind="mcp", team_id=team, name=llm["name"])
    assert one(llm["id"])["is_on"]  # 같은 팀, 같은 이름이어도 서로 끄지 않는다

    saved = mcp(
        policy,
        tool_mode="chosen",
        tools={server: ["b", "a", "a"]},
        result_mode="chosen",
        result_guardrail_ids=[rail],
    )
    assert saved.status_code == 200, saved.text
    body = saved.json()
    assert body["tools"] == {str(server): ["a", "b"]}
    assert body["guardrails"] == []
    assert [r["id"] for r in body["result_guardrails"]] == [rail]
    change = client.get("/policies/changes").json()[0]
    assert change["policy"] == f"MCP {policy['name']}"
    assert change["summary"].endswith("도구(2개 허용)")

    kinds = {p["kind"] for p in client.get("/policies").json()}
    assert kinds == {"llm"}
    all_mcp = client.get("/policies", params={"kind": "mcp"}).json()
    first = next(p for p in all_mcp if p["is_base"])
    assert policy["id"] in [p["id"] for p in all_mcp]
    rows = client.get("/policies/applied", params={"kind": "mcp"}).json()
    row = next(r for r in rows if r["team_id"] == team)
    assert row["policy_ids"] == [policy["id"], first["id"]]
    assert row["tool_policy_id"] == row["result_policy_id"] == policy["id"]
    assert row["guard_policy_id"] == first["id"]
    deleted = client.delete(f"/guardrails/{rail}", params={"reason": "시험"})
    assert deleted.status_code == 409

    # 하나도 고르지 않으면 그 팀은 도구를 쓰지 못한다
    assert mcp(body, tool_mode="chosen", tools={server: []}).json()["tools"] == {}
    assert mcp(first, tool_mode="follow").status_code == 400
    assert mcp(body, tools={2**40: ["a"]}, tool_mode="chosen").status_code == 409


@pytest.mark.parametrize(
    "body",
    [
        {"tool_mode": "all"},
        {"result_mode": "all"},
        {"kind": "mcp", "alias_mode": "all"},
        {"kind": "mcp", "tools": {"1": ["a"]}},
        {"kind": "mcp", "result_mode": "chosen"},
    ],
)
def test_refuse_setting_of_other_kind(body):
    response = client.post("/policies", json={"name": only("정책")} | body)
    assert response.status_code == 422
