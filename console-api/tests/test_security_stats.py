"""실제 DB로 테스트한다. 다른 기록과 섞이지 않게 2019년 날짜를 쓰고, 끝날 때 지운다."""

import json
import os
import uuid
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from app.auth import ROLES
from app.db import connect
from app.main import app

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)

BLOCKED = "personal_info_blocked"
# 한국 시간, 직원, 오류, 막거나 가린 값, 기록만 한 값
LOGS = [
    ("2019-03-02 00:00", "Stat-1", BLOCKED, {"카드번호": 2, "전화번호": 1}, None),
    ("2019-03-02 12:00", "stat-1", None, {"전화번호": 1}, {"고객번호": 1}),
    ("2019-03-03 23:59", "stat-1", "provider_error", {"전화번호": 1}, None),
    ("2019-03-03 12:00", None, None, None, None),
    (
        "2019-03-01 23:59",
        "stat-1",
        BLOCKED,
        {"카드번호": 1},
        {"고객번호": 1},
    ),  # 앞 기간
    ("2019-02-28 00:00", "stat-1", None, None, None),  # 앞 기간의 첫날
    ("2019-02-27 23:59", "stat-1", BLOCKED, {"카드번호": 1}, None),  # 그 전날
    ("2019-03-04 00:00", "stat-1", BLOCKED, {"카드번호": 1}, None),  # 다음 날
]
# 한국 시간, 상태, 오류, 막거나 가린 값. 2018년이라 위의 질문과 섞이지 않는다
MCP_LOGS = [
    (
        "2018-03-02 00:00",
        "blocked_guardrail",
        "input_personal_info_blocked",
        "카드번호",
    ),
    ("2018-03-02 01:00", "blocked_guardrail", "output_personal_info_blocked", "이메일"),
    ("2018-03-02 02:00", "ok", None, "이메일"),
    ("2018-03-02 03:00", "ok", None, None),
    # 찾은 값 없이 막은 것은 걸린 것이 아니다
    ("2018-03-02 04:00", "blocked_permission", "tool_not_allowed", None),
    ("2018-03-02 05:00", "blocked_guardrail", "privacy_check_unavailable", None),
]
# 일, 판단한 데까지의 시각, 판단, 막은 종류
REVIEWS = [
    ("a", "2019-03-02 09:00", "개인정보 맞음", ["카드번호"]),
    ("a", "2019-03-02 10:00", "개인정보 아님", ["카드번호", "전화번호"]),  # 마지막 판단
    ("b", "2019-03-03 09:00", "개인정보 맞음", ["카드번호"]),
    ("c", "2019-03-03 09:00", "개인정보 아님", ["카드번호"]),
    ("c", "2019-03-03 09:00", "다시 열기", ["카드번호"]),
    ("d", "2019-03-03 09:00", "계정 중지", ["카드번호"]),
    ("e", "2019-03-01 09:00", "개인정보 아님", ["카드번호"]),  # 앞 기간
]


@pytest.fixture
def teams():
    """돈을 낸 팀과 직원의 팀"""
    payer, own = (
        client.post("/teams", json={"name": f"test-{uuid.uuid4()}"}).json()
        for _ in range(2)
    )
    key = client.post(f"/teams/{payer['id']}/keys", json={"name": "챗봇"}).json()["id"]
    with connect() as conn:
        conn.execute(
            "INSERT INTO login_accounts (employee_no, name, team_id)"
            " VALUES ('stat-1', '김직원', %s)",
            (own["id"],),
        )
        for time, user, error, info, logged in LOGS:
            conn.execute(
                """
                INSERT INTO request_logs (id, team_id, api_key_id, model_alias,
                    is_streaming, status_code, user_id, error_code, latency_ms,
                    personal_info, logged_info, created_at)
                VALUES (%s, %s, %s, 'a', false, 200, %s, %s, 5, %s, %s,
                    %s::timestamp AT TIME ZONE 'Asia/Seoul')
                """,
                (
                    uuid.uuid4(),
                    payer["id"],
                    key,
                    user,
                    error,
                    info and json.dumps(info),
                    logged and json.dumps(logged),
                    time,
                ),
            )
        for time, status, error, kind in MCP_LOGS:
            conn.execute(
                """
                INSERT INTO mcp_call_logs (id, team_id, api_key_id, user_id, server_name,
                    tool_name, status, error_code, personal_info, created_at)
                VALUES (%s, %s, %s, 'stat-1', 'github', 'get_issue', %s, %s, %s,
                    %s::timestamp AT TIME ZONE 'Asia/Seoul')
                """,
                (
                    uuid.uuid4(),
                    payer["id"],
                    key,
                    status,
                    error,
                    kind and json.dumps({kind: 1}),
                    time,
                ),
            )
        # 질문과 MCP가 함께 있는 날
        conn.execute(
            """
            INSERT INTO request_logs (id, team_id, api_key_id, model_alias, is_streaming,
                status_code, user_id, latency_ms, personal_info, created_at)
            VALUES (%s, %s, %s, 'a', false, 200, 'stat-1', 5, '{"이메일": 1}',
                '2018-03-02 06:00+09')
            """,
            (uuid.uuid4(), payer["id"], key),
        )
        for task, until, result, kinds in REVIEWS:
            conn.execute(
                """
                INSERT INTO security_reviews (task_id, result, task, seen_until, name)
                VALUES (%s, %s, %s, %s::timestamp AT TIME ZONE 'Asia/Seoul', '관리자')
                """,
                (
                    f"info:stat-test:{task}",
                    result,
                    json.dumps({"hits": [{"kinds": {k: 1}} for k in kinds]}),
                    until,
                ),
            )
    yield payer["name"], own["name"]
    ids = [payer["id"], own["id"]]
    with connect() as conn:
        conn.execute(
            "DELETE FROM security_reviews WHERE task_id LIKE 'info:stat-test:%'"
        )
        for table in ("request_logs", "mcp_call_logs", "api_keys", "services"):
            conn.execute(f"DELETE FROM {table} WHERE team_id = ANY(%s)", (ids,))
        conn.execute("DELETE FROM login_accounts WHERE employee_no = 'stat-1'")
        conn.execute("DELETE FROM teams WHERE id = ANY(%s)", (ids,))


def read(start="2019-03-02", end="2019-03-03"):
    return client.get("/stats/security", params={"start": start, "end": end})


def test_이번_기간과_앞_기간을_나누어_센다(teams):
    found = read().json()
    assert found["current"] == {
        "requests": 4, "blocked": 1, "masked": 2, "judged": 2, "wrong": 1,
    }  # fmt: skip
    assert found["previous"] == {
        "requests": 2, "blocked": 1, "masked": 0, "judged": 1, "wrong": 1,
    }  # fmt: skip
    assert [
        (d["day"], d["requests"], d["blocked"], d["masked"]) for d in found["days"]
    ] == [
        ("2019-03-02", 2, 1, 1),
        ("2019-03-03", 2, 0, 1),
    ]


def test_종류마다_걸린_질문과_잘못_막은_일을_센다(teams):
    kinds = {k["name"]: k for k in read().json()["kinds"]}
    names = ("judged", "wrong", "blocked", "masked", "logged", "previous")
    counts = {name: tuple(k[n] for n in names) for name, k in kinds.items()}
    assert {name: found for name, found in counts.items() if any(found)} == {
        "전화번호": (1, 1, 1, 2, 0, 0),
        "카드번호": (2, 1, 1, 0, 0, 1),
        "고객번호": (0, 0, 0, 0, 1, 0),
    }
    # 걸리지 않은 검사 대상도 나오고, 가드레일에 담지 않은 것은 검사하지 않는다고 알린다
    assert kinds["주민등록번호"]["is_checked"] and kinds["API 키"]["is_checked"]
    assert not kinds["고객번호"]["is_checked"]


def test_직원의_팀으로_세고_직원을_모르면_돈을_낸_팀으로_센다(teams):
    payer, own = teams
    found = {t.pop("name"): tuple(t.values()) for t in read().json()["teams"]}
    assert found == {own: (3, 1, 2, "전화번호"), payer: (1, 0, 0, None)}


@pytest.mark.parametrize(
    ("picked", "times"),
    [
        ({}, ["03-03 23:59", "03-02 12:00", "03-02 00:00"]),
        ({"result": "blocked"}, ["03-02 00:00"]),
        ({"result": "masked"}, ["03-03 23:59", "03-02 12:00"]),
        ({"result": "logged"}, ["03-02 12:00"]),
        ({"result": "logged", "kind": "고객번호"}, ["03-02 12:00"]),
        ({"kind": "카드번호"}, ["03-02 00:00"]),
        ({"kind": "고객번호"}, []),
        ({"start": "2019-03-03"}, ["03-03 23:59"]),
        ({"team": "없는 팀"}, []),
    ],
)
def test_걸린_질문을_골라_본다(teams, picked, times):
    found = client.get(
        "/stats/security/requests",
        params={"start": "2019-03-02", "end": "2019-03-03"} | picked,
    ).json()
    korea = ZoneInfo("Asia/Seoul")
    assert found["total"] == len(times)
    assert [
        datetime.fromisoformat(h["at"]).astimezone(korea).strftime("%m-%d %H:%M")
        for h in found["hits"]
    ] == times
    for hit in found["hits"]:
        assert (hit["employee"], hit["team"], hit["service"]) == (
            "김직원",
            teams[1],
            "챗봇",
        )


@pytest.mark.parametrize(
    ("source", "sums", "tools"),
    [
        (None, (7, 2, 2), [None, "", " 결과", ""]),
        ("question", (1, 0, 1), [None]),
        ("mcp", (6, 2, 1), ["", " 결과", ""]),
    ],
)
def test_질문과_MCP를_함께_세고_나누어_본다(teams, source, sums, tools):
    params = {"start": "2018-03-02", "end": "2018-03-02"}
    params |= {"source": source} if source else {}
    stats = client.get("/stats/security", params=params).json()
    current = stats["current"]
    assert (current["requests"], current["blocked"], current["masked"]) == sums
    assert [t["name"] for t in stats["teams"]] == [teams[1]]
    found = client.get("/stats/security/requests", params=params).json()
    assert found["total"] == sums[1] + sums[2]
    assert [h["tool"] for h in found["hits"]] == [
        t if t is None else f"github · get_issue{t}" for t in tools
    ]


@pytest.mark.parametrize("source", ["question", "mcp"])
@pytest.mark.parametrize(("url", "is_checked"), [("http://pii", True), ("", False)])
def test_이름을_찾는_서버가_없으면_검사하지_않는다고_알린다(
    monkeypatch, source, url, is_checked
):
    monkeypatch.setattr("app.gateway.PII_URL", url)
    with connect() as conn:
        made = conn.execute(
            "INSERT INTO guardrail_items (name, built_in, method)"
            " SELECT '이름', 'name', method FROM guardrail_items WHERE built_in = 'card'"
            " ON CONFLICT DO NOTHING RETURNING id"
        ).fetchone()
        item = conn.execute(
            "SELECT id FROM guardrail_items WHERE built_in = 'name'"
        ).fetchone()[0]
        joined = conn.execute(
            "INSERT INTO guardrail_members (guardrail_id, item_id, action, position)"
            " SELECT min(id), %s, 'log', 999 FROM guardrails"
            " ON CONFLICT DO NOTHING RETURNING item_id",
            (item,),
        ).fetchone()
    try:
        params = {"start": "2018-03-02", "end": "2018-03-02", "source": source}
        stats = client.get("/stats/security", params=params).json()
        kinds = {k["name"]: k["is_checked"] for k in stats["kinds"]}
        assert kinds["이름"] == is_checked
        assert kinds["카드번호"]
    finally:
        with connect() as conn:
            if joined:
                conn.execute(
                    "DELETE FROM guardrail_members WHERE item_id = %s", (item,)
                )
            if made:
                conn.execute("DELETE FROM guardrail_items WHERE id = %s", (item,))


def test_기록이_없으면_모두_0이다():
    found = read("2018-01-01", "2018-01-03").json()
    assert found["current"] == found["previous"]
    assert set(found["current"].values()) == {0}
    assert len(found["days"]) == 3
    assert not any(k["blocked"] + k["masked"] for k in found["kinds"])
    assert found["teams"] == []


@pytest.mark.parametrize(
    ("start", "end"),
    [
        ("2020-03-03", "2020-03-01"),
        ("2020-01-01", "2020-12-31"),
        ("0001-01-01", "0001-01-02"),
        ("9999-12-31", "9999-12-31"),
    ],
)
def test_셀_수_없는_기간은_거절한다(start, end):
    assert read(start, end).status_code == 422


def test_보안_관리자와_감사자가_본다():
    from app.auth import NEEDED

    needed = NEEDED[("GET", "/stats/security")]
    assert {role for role, can in ROLES.items() if needed in can} == {
        "security_admin",
        "auditor",
    }
