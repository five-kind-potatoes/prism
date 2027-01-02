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
FAKE = {"provider": "fake", "model": "fake-model"}
CLAUDE = {"provider": "fake-claude", "model": "fake-claude-model"}


@pytest.fixture
def team():
    team = client.post("/teams", json={"name": f"test-{uuid.uuid4()}"}).json()
    yield team
    with connect() as conn:
        for table in ("budget_alerts", "request_logs", "api_keys", "services"):
            conn.execute(f"DELETE FROM {table} WHERE team_id = %s", (team["id"],))
        conn.execute("DELETE FROM teams WHERE id = %s", (team["id"],))


@pytest.fixture
def alias():
    name = f"test-{uuid.uuid4()}"
    client.put(f"/aliases/{name}", json=FAKE)
    yield name
    with connect() as conn:
        conn.execute("DELETE FROM model_aliases WHERE alias = %s", (name,))


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("PATCH", "/teams/1/limits"),
        ("PATCH", "/teams/1/keys/1/limits"),
        ("GET", "/usage"),
        ("GET", "/teams/1/usage"),
        ("GET", "/teams/1/usage/users"),
        ("GET", "/budget-alerts"),
        ("GET", "/aliases/a/fallbacks"),
        ("PUT", "/aliases/a/fallbacks"),
    ],
)
def test_관리자_토큰이_없으면_거부한다(method, path):
    assert TestClient(app).request(method, path, json={}).status_code == 401


def test_새_팀에는_기본_한도가_있다(team):
    assert float(team["monthly_budget_usd"]) == 50
    assert team["on_limit"] == "block"
    assert (team["requests_per_minute"], team["tokens_per_minute"]) == (300, 1_000_000)


def test_보낸_항목만_바꾼다(team):
    changed = client.patch(
        f"/teams/{team['id']}/limits", json={"monthly_budget_usd": 0.1}
    ).json()
    assert float(changed["monthly_budget_usd"]) == 0.1
    assert changed | {"monthly_budget_usd": 0} == team | {"monthly_budget_usd": 0}


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"monthly_budget_usd": -1},
        {"requests_per_minute": 0},
        {"on_limit": "wrong"},
        {"on_limit": "downgrade"},
        {"on_limit": "downgrade", "low_cost_alias": "no-such-alias"},
        {"budget": 1},
    ],
)
def test_잘못된_한도는_거부한다(team, body):
    assert client.patch(f"/teams/{team['id']}/limits", json=body).status_code == 422


def test_저비용_모델로_전환하도록_정한다(team):
    body = {"on_limit": "downgrade", "low_cost_alias": "prism-fake"}
    changed = client.patch(f"/teams/{team['id']}/limits", json=body).json()
    assert changed["low_cost_alias"] == "prism-fake"


def test_키를_교체해도_분당_한도가_이어진다(team):
    path = f"/teams/{team['id']}/keys"
    key = client.post(path, json={"name": "챗봇"}).json()
    assert (key["requests_per_minute"], key["tokens_per_minute"]) == (100, 300_000)
    changed = client.patch(
        f"{path}/{key['id']}/limits", json={"requests_per_minute": 5}
    )
    assert changed.json()["requests_per_minute"] == 5
    new = client.post(f"{path}/{key['id']}/rotate", json={}).json()
    assert (new["requests_per_minute"], new["tokens_per_minute"]) == (5, 300_000)
    assert new["key"].startswith(new["key_prefix"])


def test_다른_팀의_키_한도는_바꿀_수_없다(team):
    key = client.post(f"/teams/{team['id']}/keys", json={"name": "챗봇"}).json()
    path = f"/teams/{team['id'] + 1}/keys/{key['id']}/limits"
    assert client.patch(path, json={"requests_per_minute": 5}).status_code == 404


def test_사용량은_이번_달만_더한다(team):
    key = client.post(f"/teams/{team['id']}/keys", json={"name": "챗봇"}).json()
    with connect() as conn:
        for cost, budget, age in [(1, 1, 0), (None, 4, 0), (7, 7, 40)]:
            conn.execute(
                """
                INSERT INTO request_logs (id, team_id, api_key_id, model_alias,
                    is_streaming, status_code, latency_ms, cost_usd, budget_usd,
                    created_at)
                VALUES (%s, %s, %s, 'a', false, 200, 1, %s, %s,
                    now() - make_interval(days => %s))
                """,
                (uuid.uuid4(), team["id"], key["id"], cost, budget, age),
            )
    usage = client.get(f"/teams/{team['id']}/usage").json()
    assert (float(usage["used_usd"]), float(usage["cost_usd"])) == (5, 1)
    assert (usage["used_percent"], usage["requests"]) == (10, 2)
    # 모든 팀을 한 번에 봐도 같은 값이다
    listed = {u["team_id"]: u for u in client.get("/usage").json()}
    same = usage | {"team_id": team["id"], "team": team["name"]}
    assert listed[team["id"]].items() >= same.items()
    assert client.get(f"/teams/{2**63 - 1}/usage").status_code == 404


def test_요청이_없거나_예산이_0인_팀도_보여준다(team):
    client.patch(f"/teams/{team['id']}/limits", json={"monthly_budget_usd": 0})
    listed = {u["team_id"]: u for u in client.get("/usage").json()}
    assert listed[team["id"]]["requests"] == 0
    assert listed[team["id"]]["used_percent"] is None


def test_직원별_사용량을_더하면_팀_사용량과_같다(team):
    other = client.post("/teams", json={"name": f"test-{uuid.uuid4()}"}).json()
    rows = [
        (team, "emp-1", 1, 1, 0),
        (team, "emp-1", None, 2, 0),
        (team, "emp-2", 1, 1, 0),
        (team, None, 1, 4, 0),
        (team, "emp-1", 7, 7, 40),  # 지난달
        (other, "emp-1", 9, 9, 0),  # 다른 팀
    ]
    keys = {
        t["id"]: client.post(f"/teams/{t['id']}/keys", json={"name": "챗봇"}).json()
        for t in (team, other)
    }
    try:
        with connect() as conn:
            for owner, user, cost, budget, age in rows:
                conn.execute(
                    """
                    INSERT INTO request_logs (id, team_id, api_key_id, model_alias,
                        is_streaming, status_code, latency_ms, user_id, input_tokens,
                        output_tokens, cost_usd, budget_usd, created_at)
                    VALUES (%s, %s, %s, 'a', false, 200, 1, %s, 10, 5, %s, %s,
                        now() - make_interval(days => %s))
                    """,
                    (
                        uuid.uuid4(),
                        owner["id"],
                        keys[owner["id"]]["id"],
                        user,
                        cost,
                        budget,
                        age,
                    ),
                )
        users = client.get(f"/teams/{team['id']}/usage/users").json()
        assert [
            (u["user_id"], u["requests"], u["input_tokens"], u["output_tokens"])
            for u in users
        ] == [(None, 1, 10, 5), ("emp-1", 2, 20, 10), ("emp-2", 1, 10, 5)]
        total = client.get(f"/teams/{team['id']}/usage").json()
        for field in ("used_usd", "cost_usd", "requests"):
            assert sum(float(u[field]) for u in users) == float(total[field])
    finally:
        with connect() as conn:
            for table in ("request_logs", "api_keys", "services"):
                conn.execute(f"DELETE FROM {table} WHERE team_id = %s", (other["id"],))
            conn.execute("DELETE FROM teams WHERE id = %s", (other["id"],))
    assert client.get(f"/teams/{2**63 - 1}/usage/users").status_code == 404


def test_대체_순서를_정하고_지운다(alias):
    path = f"/aliases/{alias}/fallbacks"
    base = {"task_name": "", "models": [CLAUDE, FAKE]}
    task = {"task_name": "연차 안내", "models": [FAKE]}
    for body in (base, task):
        assert client.put(path, json=body).status_code == 200
    assert client.get(path).json() == [base, task]
    client.put(path, json={"models": []})
    assert client.get(path).json() == [task]


def test_잘못된_대체_순서는_기존_설정을_바꾸지_않는다(alias):
    path = f"/aliases/{alias}/fallbacks"
    client.put(path, json={"models": [CLAUDE]})
    wrong = {"provider": "fake", "model": "no-such-model"}
    assert client.put(path, json={"models": [FAKE, wrong]}).status_code == 404
    assert client.put(path, json={"models": [FAKE, FAKE]}).status_code == 422
    assert client.get(path).json()[0]["models"] == [CLAUDE]
    unknown = "/aliases/no-such-alias/fallbacks"
    assert client.put(unknown, json={"models": []}).status_code == 404
