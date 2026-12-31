"""실제 DB로 테스트한다. 테스트가 만든 데이터는 끝날 때 지운다."""

import os
import uuid

import pytest
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)

# 한국 시간, 서비스, 모델, 직원, 오류, 비용, 응답 시간, 찾은 개인정보
LOGS = [
    ("2020-03-01 00:00", "챗봇", "m1", "emp-1", None, 1, 100, None),
    ("2020-03-01 23:59", "챗봇", "m1", "emp-1", None, 2, 300, '{"전화번호": 1}'),
    ("2020-03-03 12:00", "검색", "m2", None, "provider_error", None, 9000, None),
    ("2020-03-03 12:00", "검색", None, None, "budget_exceeded", None, 5, None),
    (
        "2020-03-03 12:00",
        "검색",
        None,
        None,
        "personal_info_blocked",
        None,
        5,
        '{"카드번호": 1}',
    ),
    ("2020-02-29 23:59", "챗봇", "m1", "emp-1", None, 50, 100, None),  # 전날
    ("2020-03-04 00:00", "챗봇", "m1", "emp-1", None, 50, 100, None),  # 다음 날
]


@pytest.fixture
def team():
    team = client.post("/teams", json={"name": f"test-{uuid.uuid4()}"}).json()
    keys = {
        name: client.post(f"/teams/{team['id']}/keys", json={"name": name}).json()["id"]
        for name in ("챗봇", "검색")
    }
    with connect() as conn:
        for time, service, model, user, error, cost, latency, info in LOGS:
            conn.execute(
                """
                INSERT INTO request_logs (id, team_id, api_key_id, model_alias,
                    provider_model, is_streaming, status_code, user_id, error_code,
                    input_tokens, output_tokens, cost_usd, latency_ms, personal_info,
                    created_at)
                VALUES (%s, %s, %s, 'a', %s, false, 200, %s, %s, 10, 5, %s, %s, %s,
                    %s::timestamp AT TIME ZONE 'Asia/Seoul')
                """,
                (
                    uuid.uuid4(),
                    team["id"],
                    keys[service],
                    model,
                    user,
                    error,
                    cost,
                    latency,
                    info,
                    time,
                ),
            )
    yield team
    with connect() as conn:
        for table in ("request_logs", "api_keys", "services"):
            conn.execute(f"DELETE FROM {table} WHERE team_id = %s", (team["id"],))
        conn.execute("DELETE FROM teams WHERE id = %s", (team["id"],))


def stats(**params):
    return client.get(
        "/stats/usage", params={"start": "2020-03-01", "end": "2020-03-03"} | params
    )


def test_기간_안의_요청만_한국_시간으로_더한다(team):
    total = stats(team_id=team["id"]).json()["total"]
    assert (total["requests"], float(total["cost_usd"])) == (5, 3)
    assert (total["input_tokens"], total["output_tokens"]) == (50, 25)


def test_규칙대로_막은_요청은_실패가_아니다(team):
    total = stats(team_id=team["id"]).json()["total"]
    assert total["failed"] == 1  # provider_error만
    assert total["average_latency_ms"] == 200  # 답변을 마친 두 건만
    assert (total["blocked"], total["masked"]) == (1, 1)


def test_요청이_없는_날도_보낸다(team):
    days = stats(team_id=team["id"]).json()["days"]
    assert [(d["day"], d["requests"]) for d in days] == [
        ("2020-03-01", 2),
        ("2020-03-02", 0),
        ("2020-03-03", 3),
    ]


def test_팀_서비스_모델_직원별로_묶는다(team):
    found = stats(team_id=team["id"]).json()

    def names(group):
        return [(s["name"], s["team"], s["requests"]) for s in found[group]]

    assert names("teams") == [(team["name"], None, 5)]
    assert names("services") == [("챗봇", team["name"], 2), ("검색", team["name"], 3)]
    assert names("models") == [("m1", None, 2), (None, None, 2), ("m2", None, 1)]
    assert names("users") == [("emp-1", team["name"], 2), (None, team["name"], 3)]


def test_명단에_있는_직원은_이름과_소속_팀을_보낸다(team):
    def users():
        found = stats(team_id=team["id"]).json()["users"]
        return [(s["employee"], s["employee_team"]) for s in found]

    assert users() == [(None, None), (None, None)]
    with connect() as conn:
        conn.execute(
            "INSERT INTO login_accounts (employee_no, name, team_id)"
            " VALUES ('emp-1', '김직원', %s)",
            (team["id"],),
        )
    try:
        assert users() == [("김직원", team["name"]), (None, None)]
        with connect() as conn:
            conn.execute(
                "UPDATE login_accounts SET team_id = NULL WHERE employee_no = 'emp-1'"
            )
        assert users() == [("김직원", None), (None, None)]
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM login_accounts WHERE employee_no = 'emp-1'")


def test_요청이_없으면_모두_0이다():
    found = stats(team_id=2**63 - 1).json()
    assert found["total"]["requests"] == 0
    assert found["total"]["average_latency_ms"] is None
    assert len(found["days"]) == 3
    assert found["teams"] == []


@pytest.mark.parametrize(
    ("start", "end"),
    [
        ("2020-03-03", "2020-03-01"),
        ("2020-01-01", "2020-12-31"),
        ("9999-12-31", "9999-12-31"),
        ("어제", "오늘"),
    ],
)
def test_잘못된_기간은_거부한다(start, end):
    assert stats(start=start, end=end).status_code == 422


def test_관리자만_볼_수_있다():
    assert TestClient(app).get("/stats/usage").status_code == 401
