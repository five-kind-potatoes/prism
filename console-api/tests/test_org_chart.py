"""실제 DB로 테스트한다. 테스트가 만든 데이터는 끝날 때 지운다."""

import os
import uuid

import pytest
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app

pytestmark = pytest.mark.usefixtures("free_edits")
client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)


@pytest.fixture
def orgs():
    """회사, 본부, 팀. 아직 이어져 있지 않다"""
    made = [
        client.post("/teams", json={"name": f"test-{uuid.uuid4()}"}).json()["id"]
        for _ in range(3)
    ]
    yield made
    with connect() as conn:
        for table in ("request_logs", "api_keys", "services"):
            conn.execute(f"DELETE FROM {table} WHERE team_id = ANY(%s)", (made,))
        conn.execute("UPDATE teams SET parent_id = NULL WHERE id = ANY(%s)", (made,))
        conn.execute("DELETE FROM teams WHERE id = ANY(%s)", (made,))


def put_under(team, parent):
    return client.put(f"/teams/{team}/parent", json={"parent_id": parent})


def spend(team, amount):
    key = client.post(f"/teams/{team}/keys", json={"name": str(uuid.uuid4())}).json()
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO request_logs (id, team_id, api_key_id, model_alias,
                is_streaming, status_code, latency_ms, budget_usd, cost_usd)
            VALUES (gen_random_uuid(), %s, %s, 'a', false, 200, 1, %s, %s)
            """,
            (team, key["id"], amount, amount),
        )


def usage(team):
    return next(u for u in client.get("/usage").json() if u["team_id"] == team)


def test_아래_조직의_사용량을_모두_더한다(orgs):
    company, division, team = orgs
    assert put_under(division, company).json()["parent_id"] == company
    assert put_under(team, division).status_code == 200
    spend(division, 1)
    spend(team, 2)
    found = client.put(f"/teams/{company}/org-budget", json={"org_budget_usd": 12})
    assert float(found.json()["org_budget_usd"]) == 12

    top = usage(company)
    assert (float(top["used_usd"]), float(top["org_used_usd"])) == (0, 3)
    assert (top["below"], top["org_used_percent"]) == (2, 25)
    assert float(usage(division)["org_used_usd"]) == 3
    alone = usage(team)
    assert (alone["below"], alone["org_budget_usd"]) == (0, None)

    # 팀을 빼면 쓴 금액도 함께 빠진다
    assert put_under(team, None).json()["parent_id"] is None
    assert float(usage(company)["org_used_usd"]) == 1


def test_가장_적게_남은_위_조직을_알려준다(orgs):
    company, division, team = orgs
    put_under(division, company)
    put_under(team, division)
    spend(team, 3)

    def left(of):
        found = usage(of)
        amount = found["org_left_usd"]
        return amount and float(amount), found["org_left_by_id"]

    def set_budget(of, amount):
        client.put(f"/teams/{of}/org-budget", json={"org_budget_usd": amount})

    assert left(team) == (None, None)  # 아무도 정하지 않았다
    set_budget(company, 10)
    set_budget(division, 20)
    assert left(team) == left(division) == (7, company)
    set_budget(division, 5)
    assert left(team) == (2, division)
    assert left(company) == (7, company)  # 아래 조직의 예산에는 걸리지 않는다
    set_budget(company, 1)
    assert left(team) == (-2, company)  # 이미 넘은 만큼 0보다 작다


def test_자신과_아래_조직은_위_조직이_될_수_없다(orgs):
    company, division, team = orgs
    put_under(division, company)
    put_under(team, division)
    for parent in orgs:
        assert put_under(company, parent).status_code == 422
    assert put_under(team, company).status_code == 200  # 위로 옮기는 것은 된다


def test_없는_팀과_틀린_값은_거부한다(orgs):
    nobody = 2**62
    assert put_under(orgs[0], nobody).status_code == 404
    assert put_under(nobody, None).status_code == 404
    assert put_under(nobody, orgs[0]).status_code == 404
    assert client.put(f"/teams/{orgs[0]}/parent", json={}).status_code == 422
    budget = f"/teams/{orgs[0]}/org-budget"
    assert client.put(budget, json={"org_budget_usd": -1}).status_code == 422
    assert client.put(budget, json={"org_budget_usd": None}).status_code == 200


def test_이름을_바꿔도_키와_예산은_그대로다(orgs):
    team, other, _ = orgs
    client.patch(f"/teams/{team}/limits", json={"monthly_budget_usd": 7})
    name = f"test-{uuid.uuid4()}"
    renamed = client.patch(f"/teams/{team}", json={"name": f" {name} "}).json()
    assert (renamed["name"], float(renamed["monthly_budget_usd"])) == (name, 7)
    assert client.patch(f"/teams/{other}", json={"name": name}).status_code == 409
    assert client.patch(f"/teams/{team}", json={"name": " "}).status_code == 422
    assert client.patch(f"/teams/{2**62}", json={"name": "없음"}).status_code == 404


def test_아무것도_이어지지_않은_팀만_지운다(orgs):
    company, division, team = orgs
    put_under(division, company)
    refused = client.delete(f"/teams/{company}")
    assert refused.status_code == 409
    assert refused.json()["detail"].endswith("남아 있는 것: 아래 조직")
    spend(team, 1)
    assert (
        client.delete(f"/teams/{team}").json()["detail"].endswith("Prism 키, 사용 기록")
    )
    assert client.delete(f"/teams/{division}").status_code == 204
    assert client.delete(f"/teams/{division}").status_code == 404
    assert client.delete(f"/teams/{company}").status_code == 204
