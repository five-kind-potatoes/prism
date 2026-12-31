"""실제 DB로 테스트한다. 테스트가 만든 데이터는 끝날 때 지운다."""

import os
import uuid
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app
from app.teams import EMPLOYEE_SERVICE

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)


@pytest.fixture
def teams():
    """운영하는 팀과 직원의 팀"""
    names = [f"test-{uuid.uuid4()}" for _ in range(2)]
    made = [client.post("/teams", json={"name": name}).json() for name in names]
    yield made
    ids = [team["id"] for team in made]
    with connect() as conn:
        for table in ("request_logs", "api_keys", "services", "login_accounts"):
            conn.execute(f"DELETE FROM {table} WHERE team_id = ANY(%s)", (ids,))
        conn.execute("DELETE FROM teams WHERE id = ANY(%s)", (ids,))


def hire(team, **columns):
    columns = {
        "employee_no": f"test-{uuid.uuid4()}",
        "name": "김직원",
        "team_id": team["id"],
    } | columns
    names = ", ".join(columns)
    marks = ", ".join(["%s"] * len(columns))
    with connect() as conn:
        found = conn.execute(
            f"INSERT INTO login_accounts ({names}) VALUES ({marks}) RETURNING id",
            tuple(columns.values()),
        ).fetchone()
    return {"id": found[0]} | columns


def issue(team, name="채팅", **body):
    return client.post(f"/teams/{team['id']}/keys", json={"name": name} | body)


def spend(key, team, employee, amount, days_ago=0):
    """employee의 팀인 team이 돈을 낸 요청"""
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO request_logs (id, team_id, api_key_id, model_alias,
                is_streaming, status_code, latency_ms, budget_usd, cost_usd, user_id,
                account_id, created_at)
            VALUES (gen_random_uuid(), %s, %s, 'a', false, 200, 1, %s, %s, %s, %s,
                now() - make_interval(days => %s))
            """,
            (
                team["id"],
                key["id"],
                amount,
                amount,
                employee["employee_no"],
                employee["id"],
                days_ago,
            ),
        )


def listed(team):
    found = client.get("/employee-limits").json()
    return [row for row in found if row["team_id"] == team["id"]]


def test_따로_정하지_않으면_팀의_기본_한도를_쓴다(teams):
    team = teams[1]
    person = hire(team)
    hire(team, is_active=False)  # 사용이 중지된 직원은 보이지 않는다
    [row] = listed(team)
    assert (row["limit_usd"], row["used_percent"]) == (None, None)

    default = f"/teams/{team['id']}/employee-limit"
    changed = client.put(default, json={"default_user_limit_usd": 10})
    assert float(changed.json()["default_user_limit_usd"]) == 10
    assert float(listed(team)[0]["limit_usd"]) == 10

    own = f"/teams/{team['id']}/employees/{person['id']}/limit"
    row = client.put(own, json={"monthly_limit_usd": 0}).json()
    assert (float(row["limit_usd"]), row["used_percent"]) == (0, None)
    assert listed(team) == [row]
    row = client.put(own, json={"monthly_limit_usd": None}).json()
    assert (row["monthly_limit_usd"], float(row["limit_usd"])) == (None, 10)
    assert client.put(default, json={"default_user_limit_usd": None}).json() == team


def test_이번_달에_쓴_금액은_팀을_옮겨도_이어진다(teams):
    owner, team = teams
    person = hire(team, monthly_limit_usd=10)
    key = issue(owner).json()
    spend(key, team, person, 4)
    spend(key, team, person, 5, days_ago=32)
    [row] = listed(team)
    assert (float(row["used_usd"]), row["used_percent"], row["requests"]) == (4, 40, 1)
    with connect() as conn:
        conn.execute(
            "UPDATE login_accounts SET team_id = %s WHERE id = %s",
            (owner["id"], person["id"]),
        )
    assert listed(team) == []
    assert float(listed(owner)[0]["used_usd"]) == 4
    usage = client.get(f"/teams/{team['id']}/usage").json()
    assert float(usage["used_usd"]) == 4  # 이미 쓴 금액은 이전 팀에 남는다


def test_다른_팀의_직원이나_없는_팀은_바꿀_수_없다(teams):
    person = hire(teams[1])
    body = {"monthly_limit_usd": 1}
    path = f"/teams/{teams[0]['id']}/employees/{person['id']}/limit"
    assert client.put(path, json=body).status_code == 404
    path = f"/teams/{teams[1]['id']}/employees/{person['id']}/limit"
    assert client.put(path, json={"monthly_limit_usd": -1}).status_code == 422
    path = f"/teams/{2**63 - 1}/employee-limit"
    assert client.put(path, json={"default_user_limit_usd": 1}).status_code == 404


def test_비용을_낼_팀을_바꾼다(teams):
    issue(teams[0])
    [service] = [
        s for s in client.get("/services").json() if s["team_id"] == teams[0]["id"]
    ]
    assert service["billed_to"] == "owner_team"
    path = f"/services/{service['id']}/billing"
    changed = client.put(path, json={"billed_to": "user_team"}).json()
    assert changed == service | {"billed_to": "user_team"}
    assert client.put(path, json={"billed_to": "아무나"}).status_code == 422
    path = f"/services/{2**63 - 1}/billing"
    assert client.put(path, json={"billed_to": "user_team"}).status_code == 404


def test_여러_팀이_낸_서비스도_통계에서_한_줄로_더한다(teams):
    owner, team = teams
    key = issue(owner).json()
    spend(key, owner, hire(owner), 1)
    spend(key, team, hire(team), 2)
    today = datetime.now(ZoneInfo("Asia/Seoul")).date()
    found = client.get(f"/stats/usage?start={today}&end={today}").json()

    def costs(group, name):
        rows = [s for s in found[group] if s["name"] == name]
        return [(s["team"], float(s["cost_usd"])) for s in rows]

    mine = [
        c for c in costs("services", "채팅") if c[0] in (owner["name"], team["name"])
    ]
    assert mine == [(owner["name"], 3)]
    assert costs("teams", owner["name"]) == [(None, 1)]
    assert costs("teams", team["name"]) == [(None, 2)]
    # 한 팀이 낸 금액만 볼 때도 서비스는 운영하는 팀의 것으로 보인다
    path = f"/stats/usage?start={today}&end={today}&team_id={team['id']}"
    [service] = client.get(path).json()["services"]
    assert (service["team"], float(service["cost_usd"])) == (owner["name"], 2)


def test_직원용_키는_주인에_연결하고_서비스_하나로_모은다(teams):
    team = teams[1]
    first, second = hire(team), hire(team, name="이직원")
    key = issue(team, "김직원 노트북", account_id=first["id"]).json()
    other = issue(team, "이직원 노트북", account_id=second["id"]).json()
    assert (key["employee"], other["employee"]) == ("김직원", "이직원")
    services = [s for s in client.get("/services").json() if s["team_id"] == team["id"]]
    assert [s["name"] for s in services] == [EMPLOYEE_SERVICE]

    path = f"/teams/{team['id']}/keys/{key['id']}/rotate"
    rotated = client.post(path, json={}).json()
    assert (rotated["name"], rotated["employee"]) == ("김직원 노트북", "김직원")
    with connect() as conn:
        owners = conn.execute(
            "SELECT DISTINCT account_id, service_id FROM api_keys WHERE id = ANY(%s)",
            ([key["id"], rotated["id"]],),
        ).fetchall()
    assert owners == [(first["id"], services[0]["id"])]
    assert issue(team).json()["employee"] is None


def test_이_팀에서_쓰고_있는_직원에게만_키를_발급한다(teams):
    outsider, stopped = hire(teams[0]), hire(teams[1], is_active=False)
    for person in (outsider, stopped, {"id": 2**63 - 1}):
        assert issue(teams[1], account_id=person["id"]).status_code == 422


def test_관리자만_볼_수_있다():
    for method, path in (
        ("GET", "/employee-limits"),
        ("PUT", "/teams/1/employee-limit"),
        ("PUT", "/teams/1/employees/1/limit"),
        ("PUT", "/services/1/billing"),
    ):
        assert TestClient(app).request(method, path, json={}).status_code == 401
