"""전사 정책의 저장과, 받은 예산·조직을 고치고 되돌리는 것을 실제 DB로 테스트한다."""

import os
import uuid

import pytest
from fastapi.testclient import TestClient

from app import company
from app.db import connect
from app.main import app

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)


def only(name):
    return f"{name}-{uuid.uuid4().hex[:8]}"


@pytest.fixture(autouse=True)
def clean():
    """끝나면 처음 값으로 돌린다."""
    with connect() as conn:
        last = conn.execute(
            "SELECT COALESCE(max(id), 0) FROM policy_changes"
        ).fetchone()[0]
    yield
    with connect() as conn:
        conn.execute(
            "DELETE FROM company_policy_items; DELETE FROM company_policy_aliases;"
            "DELETE FROM company_policy_servers; DELETE FROM company_policy;"
            "INSERT INTO company_policy DEFAULT VALUES"
        )
        conn.execute("DELETE FROM policy_changes WHERE id > %s", (last,))


@pytest.fixture
def orgs():
    """받은 조직. 본부 아래에 팀이 둘이다."""
    with connect() as conn:
        ids = []
        for name, parent, own, total in (
            ("본부", None, 0, 300),
            ("가팀", 0, 100, None),
            ("나팀", 0, 200, None),
        ):
            row = conn.execute(
                """
                INSERT INTO teams (name, code, parent_id, synced_parent_id, hr_synced_at,
                    monthly_budget_usd, synced_monthly_usd, org_budget_usd,
                    synced_org_usd, budget_synced_at)
                VALUES (%(name)s, %(name)s, %(parent)s, %(parent)s, now(), %(own)s,
                    %(own)s, %(total)s, %(total)s, now()) RETURNING id
                """,
                {
                    "name": only(name),
                    "parent": None if parent is None else ids[parent],
                    "own": own,
                    "total": total,
                },
            ).fetchone()
            ids.append(row[0])
    yield ids
    with connect() as conn:
        conn.execute("UPDATE teams SET parent_id = NULL WHERE id = ANY(%s)", (ids,))
        conn.execute("DELETE FROM teams WHERE id = ANY(%s)", (ids,))


def read():
    return client.get("/company-policy").json()


def save(code=200, **change):
    now = read()
    body = {
        "approves_budget": now["approves_budget"],
        "approves_exception": now["approves_exception"],
        "can_edit_budget": now["can_edit_budget"],
        "can_edit_org": now["can_edit_org"],
        "budget_move": now["budget_move"],
        "org_move": now["org_move"],
        "items": {},
        "blocked_aliases": [a["alias"] for a in now["aliases"] if not a["is_allowed"]],
        "servers": {},
        "version": now["version"],
        "reason": "시험",
    }
    response = client.put("/company-policy", json=body | change)
    assert response.status_code == code, response.text
    return response.json()


def team(team_id):
    return next(t for t in client.get("/teams").json() if t["id"] == team_id)


def mine(ids):
    return [e for e in read()["edits"] if e["team_id"] in ids]


def test_starts_with_everything_on():
    now = read()
    assert {item["mode"] for item in now["items"]} == {"always"}
    assert all(alias["is_allowed"] for alias in now["aliases"])
    assert all(server["allowed"] is None for server in now["servers"])
    assert now["approves_budget"] and not now["can_edit_budget"]


def test_save_items_and_models():
    item = read()["items"][0]
    alias = read()["aliases"][0]["alias"]
    after = save(items={item["id"]: "team"}, blocked_aliases=[alias])
    assert after["items"][0]["mode"] == "team"
    assert [a["alias"] for a in after["aliases"] if not a["is_allowed"]] == [alias]
    change = client.get("/policies/changes").json()[0]
    assert change["policy"] == "전사 정책" and change["reason"] == "시험"
    assert change["summary"] == f"{item['name']}(팀에서 선택), {alias}(막기)"
    # 보내지 않은 검사 항목은 그대로다
    assert save(can_edit_org=True)["items"][0]["mode"] == "team"
    save(400)
    save(409, version=1)
    save(422, blocked_aliases=[a["alias"] for a in read()["aliases"]])
    save(409, items={999_999: "team"})
    log = client.get("/admin-actions").json()
    assert "전사 정책 수정" in str(log) and "시험" in str(log)


def test_remove_item_used_by_policy():
    item = read()["items"][0]
    rail = next(
        r for r in client.get("/guardrails").json() if r["name"] in item["guardrails"]
    )
    name = uuid.uuid4().hex[:8]
    policy = client.post(
        "/policies",
        json={
            "name": name,
            "guard_mode": "chosen",
            "guardrail_ids": [rail["id"]],
        },
    ).json()
    try:
        assert name in read()["items"][0]["used_by"]
        after = save(items={item["id"]: "out"})["items"][0]
        assert after["mode"] == "out" and name in after["used_by"]
    finally:
        client.delete(f"/policies/{policy['id']}", params={"reason": "시험"})
    assert name not in read()["items"][0]["used_by"]


def test_choose_tools_of_server():
    name = f"t-{uuid.uuid4().hex[:8]}"
    with connect() as conn:
        server = conn.execute(
            """
            INSERT INTO mcp_servers (name, display_name, url, cached_tools)
            VALUES (%s, %s, 'http://x', '[{"name": "read"}, {"name": "write"}]')
            RETURNING id
            """,
            (name, name),
        ).fetchone()[0]
    try:
        after = save(servers={server: ["read"]})
        found = next(s for s in after["servers"] if s["id"] == server)
        assert found["allowed"] == ["read"] and len(found["tools"]) == 2
        after = save(servers={server: []})
        assert client.get("/policies/changes").json()[0]["summary"] == f"{name}(빼기)"
        save(servers={server: None})
        assert (
            next(s for s in read()["servers"] if s["id"] == server)["allowed"] is None
        )
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM mcp_servers WHERE id = %s", (server,))


def test_edit_synced_budget_and_restore(orgs):
    top, a, _ = orgs
    path, body = f"/teams/{a}/limits", {"monthly_budget_usd": 150}
    assert team(a)["is_budget_locked"]
    assert client.patch(path, json=body | {"reason": "행사"}).status_code == 409
    save(can_edit_budget=True, budget_move=100)
    assert not team(a)["is_budget_locked"]
    assert client.patch(path, json=body).status_code == 422
    assert client.patch(path, json=body | {"reason": "행사"}).status_code == 200
    [edit] = mine(orgs)
    assert (float(edit["synced"]), float(edit["now"])) == (100, 150)
    assert edit["reason"] == "행사" and edit["item"] == "월 예산"

    # 파일을 다시 올려도 고친 값은 그대로이고, 본부는 받은 값으로 계산한다
    rows = [
        {"name": team(top)["name"], "budget": "400"},
        {"name": team(a)["name"], "budget": "120"},
    ]
    result = client.post("/budgets/import", json={"rows": rows})
    assert result.status_code == 200, result.text
    assert "관리자가 고친 값 유지" in result.json()[1]["message"]
    assert float(team(a)["monthly_budget_usd"]) == 150
    assert float(team(top)["monthly_budget_usd"]) == 400 - 120 - 200
    assert float(mine(orgs)[0]["synced"]) == 120

    undo = {"kind": "budget", "reason": "행사 끝"}
    assert client.post(f"/teams/{a}/restore", json=undo).status_code == 204
    assert float(team(a)["monthly_budget_usd"]) == 120 and not mine(orgs)
    assert client.post(f"/teams/{a}/restore", json=undo).status_code == 409
    assert "예산" in str(client.get("/admin-actions").json())


def test_lock_brings_back_synced_values(orgs):
    top, a, b = orgs
    save(can_edit_budget=True, budget_move=100, can_edit_org=True, org_move=99)
    budget = {"org_budget_usd": 500, "reason": "증액"}
    assert client.put(f"/teams/{top}/org-budget", json=budget).status_code == 200
    move = {"parent_id": b, "reason": "먼저 이동"}
    assert client.put(f"/teams/{a}/parent", json=move).status_code == 200
    assert {(e["kind"], e["item"]) for e in mine(orgs)} == {
        ("budget", "조직 전체 예산"),
        ("org", "위 조직"),
    }
    save(can_edit_budget=False, can_edit_org=False)
    assert not mine(orgs)
    assert float(team(top)["org_budget_usd"]) == 300
    assert team(a)["parent_id"] == top and team(a)["is_parent_locked"]


def test_org_import_keeps_edited_parent(orgs):
    top, a, b = orgs
    save(can_edit_org=True, org_move=99)
    client.put(f"/teams/{a}/parent", json={"parent_id": b, "reason": "이동"})
    names = {id_: team(id_)["name"] for id_ in orgs}

    def rows(parent_of_b):
        return {
            "rows": [
                {"code": names[top], "name": names[top]},
                {"code": names[a], "name": names[a], "parent": names[top]},
                {"code": names[b], "name": names[b], "parent": names[parent_of_b]},
            ]
        }

    result = client.post("/teams/import", json=rows(top)).json()
    assert "고친 위 조직 유지" in next(
        r["message"] for r in result if r["name"] == names[a]
    )
    assert team(a)["parent_id"] == b and mine(orgs)
    # 파일에서 나팀이 가팀 아래로 오면 고친 값과 물고 돈다
    wrong = client.post("/teams/import/preview", json=rows(a)).json()
    assert "맞지 않음" in str(wrong)
    assert client.post("/teams/import", json=rows(a)).status_code == 409


def test_refuse_restore_into_loop(orgs):
    top, a, b = orgs
    save(can_edit_org=True, org_move=99)
    with connect() as conn:  # 받은 값은 본부 > 나팀 > 가팀
        conn.execute("UPDATE teams SET synced_parent_id = %s WHERE id = %s", (b, a))
    for id_, parent in ((a, top), (b, a)):
        move = {"parent_id": parent, "reason": "이동"}
        assert client.put(f"/teams/{id_}/parent", json=move).status_code == 200
    undo = {"kind": "org", "reason": "되돌리기"}
    assert client.post(f"/teams/{a}/restore", json=undo).status_code == 409
    save(can_edit_org=False)  # 한꺼번에 되돌리면 된다
    assert team(a)["parent_id"] == b and team(b)["parent_id"] == top


def test_count_only_open_exceptions():
    """기간이 지난 신청은 결재를 기다리고 있어도 세지 않는다."""
    item = read()["items"][0]["id"]
    with connect() as conn:
        now = company.read(conn).items[0].used_by
        for start, end in (("-9", "-2"), ("0", "5")):
            conn.execute(
                "WITH a AS (INSERT INTO login_accounts (employee_no, name, team_id)"
                " SELECT gen_random_uuid(), '시험', min(id) FROM teams RETURNING id),"
                " e AS (INSERT INTO security_exceptions"
                " (account_id, start_on, end_on, title, reason)"
                " SELECT id, current_date + %s::int, current_date + %s::int,"
                " '시험', '시험' FROM a RETURNING id)"
                " INSERT INTO security_exception_items SELECT id, %s, '시험' FROM e",
                (start, end, item),
            )
        assert company.read(conn).items[0].used_by == [*now, "보안 예외 1건"]
        conn.rollback()
