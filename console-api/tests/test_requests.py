import os
import uuid
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app

ADMIN = {"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
client = TestClient(app, headers=ADMIN)


@pytest.fixture
def request_log():
    team = client.post("/teams", json={"name": f"test-{uuid.uuid4()}"}).json()
    key = client.post(f"/teams/{team['id']}/keys", json={"name": "챗봇"}).json()
    request_id = str(uuid.uuid4())
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO request_logs (id, team_id, api_key_id, model_alias,
                is_streaming, status_code, latency_ms, cost_usd,
                user_id, personal_info, requested_alias, route_reason)
            VALUES (%s, %s, %s, 'prism-fast', false, 200, 10, 0.00001234,
                'emp-1', '{"전화번호": 2}', 'prism-auto', 'embedding_router')
            """,
            (request_id, team["id"], key["id"]),
        )
    yield {"id": request_id, "team": team}
    with connect() as conn:
        conn.execute("DELETE FROM request_logs WHERE team_id = %s", (team["id"],))
        conn.execute("DELETE FROM api_keys WHERE team_id = %s", (team["id"],))
        conn.execute("DELETE FROM services WHERE team_id = %s", (team["id"],))
        conn.execute("DELETE FROM teams WHERE id = %s", (team["id"],))


def test_요청_ID로_기록을_찾는다(request_log):
    found = client.get(f"/requests/{request_log['id']}").json()
    assert found["team"] == request_log["team"]["name"]
    assert found["service"] == "챗봇"
    assert found["cost_usd"] == "0.00001234"
    assert found["input_tokens"] is None
    assert found["user_id"] == "emp-1"
    assert found["model_alias"] == "prism-fast"
    assert found["requested_alias"] == "prism-auto"
    assert found["route_reason"] == "embedding_router"
    assert found["personal_info"] == {"전화번호": 2}


def test_팀별로_목록을_본다(request_log):
    team_id = request_log["team"]["id"]
    listed = client.get("/requests", params={"team_id": team_id}).json()
    assert [r["id"] for r in listed] == [request_log["id"]]
    assert client.get("/requests", params={"team_id": 2**63 - 1}).json() == []


def test_막은_요청과_가린_요청을_따로_본다(request_log):
    team_id = request_log["team"]["id"]

    def listed(**query):
        found = client.get("/requests", params={"team_id": team_id, **query})
        return [r["id"] for r in found.json()]

    assert listed(privacy="masked") == [request_log["id"]]
    assert listed(privacy="blocked") == []
    with connect() as conn:
        conn.execute(
            "UPDATE request_logs SET error_code = 'personal_info_blocked'"
            " WHERE id = %s",
            (request_log["id"],),
        )
    assert listed(privacy="masked") == []
    today = datetime.now(ZoneInfo("Asia/Seoul")).date()
    assert listed(privacy="blocked", start=today) == [request_log["id"]]
    assert listed(privacy="blocked", start=today + timedelta(days=1)) == []


def test_명단에_있는_직원은_이름을_보낸다(request_log):
    path = f"/requests/{request_log['id']}"
    assert client.get(path).json()["employee"] is None
    with connect() as conn:
        conn.execute(
            "INSERT INTO login_accounts (employee_no, name) VALUES ('emp-1', '김직원')"
        )
    try:
        assert client.get(path).json()["employee"] == "김직원"
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM login_accounts WHERE employee_no = 'emp-1'")


def test_없는_요청은_404를_보낸다():
    assert client.get(f"/requests/{uuid.uuid4()}").status_code == 404


def test_관리자만_볼_수_있다():
    assert TestClient(app).get("/requests").status_code == 401
    assert TestClient(app).get(f"/requests/{uuid.uuid4()}").status_code == 401


def add(team, key, **values):
    """request_log과 같은 팀에 요청을 하나 더 넣는다."""
    row = {
        "id": str(uuid.uuid4()),
        "team_id": team["id"],
        "api_key_id": key,
        "model_alias": "prism-fast",
        "is_streaming": False,
        "status_code": 200,
        "latency_ms": 10,
    } | values
    with connect() as conn:
        conn.execute(
            f"INSERT INTO request_logs ({', '.join(row)})"
            f" VALUES ({', '.join(['%s'] * len(row))})",
            list(row.values()),
        )
    return row["id"]


@pytest.fixture
def many_logs(request_log):
    """가린 요청 하나(request_log)에 여러 결과의 요청을 더한다."""
    team = request_log["team"]
    with connect() as conn:
        key = conn.execute(
            "SELECT api_key_id FROM request_logs WHERE id = %s", (request_log["id"],)
        ).fetchone()[0]
    korea = ZoneInfo("Asia/Seoul")
    made = {
        "가림": request_log["id"],
        "자정 앞": add(
            team, key, created_at=datetime(2020, 1, 1, 23, 59, tzinfo=korea)
        ),
        "자정 뒤": add(
            team,
            key,
            created_at=datetime(2020, 1, 2, 0, 0, tzinfo=korea),
            attempts=2,
            personal_info='{"이메일": 1}',
            provider_model="Model-B",
        ),
        "막음": add(
            team,
            key,
            created_at=datetime(2020, 1, 3, tzinfo=korea),
            error_code="personal_info_blocked",
            personal_info='{"이메일": 1}',
            provider_model="model-a",
        ),
        "공급사 오류": add(
            team,
            key,
            created_at=datetime(2020, 1, 4, tzinfo=korea),
            error_code="provider_timeout",
            personal_info='{"이메일": 1}',
        ),
    }

    def search(**params):
        found = client.get(
            "/requests/search", params={"place": team["name"], "limit": 100} | params
        ).json()
        names = {request_id: name for name, request_id in made.items()}
        return [names[r["id"]] for r in found["requests"]], found

    return team["name"], search


def test_모든_요청에서_결과와_날짜로_찾는다(many_logs):
    team, search = many_logs
    names, found = search()
    assert names == ["가림", "공급사 오류", "막음", "자정 뒤", "자정 앞"]
    assert found["total"] == 5
    picked = {
        "개인정보 마스킹": ["가림", "공급사 오류", "자정 뒤"],
        "개인정보 차단": ["막음"],
        "응답 실패": ["공급사 오류"],
        "응답 완료": ["자정 앞"],
        "재시도 후 응답": ["자정 뒤"],
        "기타": [],
    }
    for kind, expected in picked.items():
        names, found = search(kind=kind)
        assert (names, found["total"]) == (expected, len(expected))

    assert search(start="2020-01-02", end="2020-01-03")[0] == ["막음", "자정 뒤"]
    assert search(end="2020-01-01")[0] == ["자정 앞"]
    assert search(end="9999-12-31")[1]["total"] == 5


def test_모든_요청을_정렬해_한_쪽씩_준다(many_logs):
    _, search = many_logs
    names, found = search(limit=2, offset=2)
    assert (names, found["total"]) == (["막음", "자정 뒤"], 5)
    # 모델을 부르지 않은 요청은 어느 쪽으로 정렬해도 맨 뒤다
    assert search(sort="model", is_down=False)[0][:2] == ["막음", "자정 뒤"]
    assert search(sort="model")[0][:2] == ["자정 뒤", "막음"]


def test_여러_낱말이_모두_들어_있는_요청을_찾는다(many_logs):
    team, search = many_logs
    assert search(query="챗봇 MODEL-b")[0] == ["자정 뒤"]
    assert search(query="챗봇 차단")[0] == ["막음"]
    assert search(query="100%_없음")[1]["total"] == 0
    assert search(place=[team, "없는 부서"])[1]["total"] == 5
    assert search(place=["없는 부서"])[1]["total"] == 0
    assert client.get("/requests/search", params={"query": "a\x00"}).status_code == 422
