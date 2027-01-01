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
        for table in ("request_logs", "api_keys", "services"):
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
