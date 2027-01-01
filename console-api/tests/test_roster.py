"""직원 명단 올리기를 실제 DB로 테스트한다. 만든 것은 끝날 때 지운다."""

import os
import uuid

import pytest
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app
from app.roster import MAX_ROWS

root = TestClient(app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"})


@pytest.fixture
def mark():
    """시험마다 다른 글자. 사번, 이메일, 팀 이름에 넣고 끝나면 지운다."""
    mark = f"test-{uuid.uuid4().hex[:8]}"
    for team in ("가", "나"):
        root.post("/teams", json={"name": f"{mark} {team}"})
    yield mark
    with connect() as conn:
        conn.execute(
            "DELETE FROM login_accounts WHERE employee_no LIKE %s", (mark + "%",)
        )
        conn.execute("DELETE FROM teams WHERE name LIKE %s", (mark + "%",))
        conn.execute("DELETE FROM admin_actions WHERE details LIKE %s", (f"%{mark}%",))


def row(mark, number, **values):
    return {"employee_no": f"{mark}-{number}", "name": f"직원{number}"} | values


def send(rows, path=""):
    return root.post(f"/accounts/import{path}", json={"rows": rows})


def statuses(rows, path="/preview"):
    response = send(rows, path)
    assert response.status_code == 200, response.text
    return [result["status"] for result in response.json()]


def saved(mark):
    accounts = root.get("/accounts").json()
    return {
        account["employee_no"].removeprefix(f"{mark}-"): account
        for account in accounts
        if account["employee_no"].startswith(mark)
    }


def test_없는_직원은_등록하고_있는_직원은_바뀐_값만_고친다(mark):
    team = f"{mark} 가"
    rows = [
        row(mark, 1, email=f"A@{mark}.kr", team=team, position="팀원"),
        row(mark, 2, email=f"b@{mark}.kr"),
    ]
    assert statuses(rows) == ["new", "new"]
    assert saved(mark) == {}  # 미리 보기는 아무것도 바꾸지 않는다
    assert statuses(rows, "") == ["new", "new"]
    first = saved(mark)["1"]
    assert (first["email"], first["team"]) == (f"a@{mark}.kr", team)
    assert (first["position"], first["role"]) == ("팀원", "employee")
    assert first["login_id"] is None  # 비밀번호는 만들지 않는다
    assert statuses(rows, "") == ["same", "same"]

    # 이메일을 서로 바꾸고, 비운 칸은 그대로 둔다
    rows = [row(mark, 1, email=f"b@{mark}.kr"), row(mark, 2, email=f"a@{mark}.kr")]
    assert statuses(rows, "") == ["changed", "changed"]
    after = saved(mark)
    assert (after["1"]["email"], after["2"]["email"]) == (
        f"b@{mark}.kr",
        f"a@{mark}.kr",
    )
    assert after["1"]["team"] == team


def test_팀을_옮기면_콘솔_역할이_꺼진다고_알린다(mark):
    assert statuses([row(mark, 1, team=f"{mark} 가")], "") == ["new"]
    account = saved(mark)["1"]
    body = {"account_ids": [account["id"]], "role": "developer"}
    assert root.put("/accounts/roles", json=body).is_success
    moved = [row(mark, 1, team=f"{mark} 나")]
    assert "콘솔 역할 해제" in send(moved, "/preview").json()[0]["message"]
    send(moved)
    assert saved(mark)["1"]["role"] == "employee"


def test_한_줄이라도_틀리면_아무것도_바꾸지_않는다(mark):
    send([row(mark, 9, email=f"used@{mark}.kr")])
    good = row(mark, 1)
    for bad in (
        row(mark, "가"),
        row(mark, 2, name=" "),
        row(mark, 2, email="메일아님"),
        row(mark, 2, email=f"used@{mark}.kr"),
        row(mark, 2, team="없는 팀"),
        row(mark, 2, position="없는 직위"),
    ):
        assert statuses([good, bad])[:2] == ["new", "error"], bad
        assert send([good, bad]).status_code == 409
    assert statuses([good, good])[:2] == ["error", "error"]
    assert set(saved(mark)) == {"9"}
    assert send([]).status_code == 422
    assert send([good] * (MAX_ROWS + 1)).status_code == 422


def test_전체_관리자만_올린다(mark):
    assert TestClient(app).post("/accounts/import", json={}).status_code == 401


def test_명단으로_받은_직원은_파일로만_바꾸고_중지는_할_수_있다(mark):
    new = row(mark, 1) | {"team_id": None}
    made = root.post("/accounts", json=new).json()
    url = f"/accounts/{made['id']}"
    assert made["hr_synced_at"] is None
    assert root.patch(url, json={"email": f"a@{mark}.kr"}).is_success

    # 손으로 등록한 계정도 명단에 있으면, 값이 같아도 그때부터 잠긴다
    [result] = send([row(mark, 1)], "/preview").json()
    assert (result["status"], result["message"]) == ("changed", "이제 파일로만 변경")
    assert statuses([row(mark, 1)], "") == ["changed"]
    assert statuses([row(mark, 1)]) == ["same"]
    for change in ({"team_id": None}, {"position_id": None}, {"email": None}):
        assert root.patch(url, json=change).status_code == 409, change
    assert root.patch(url, json={"email": None, "is_active": False}).status_code == 409
    locked = saved(mark)["1"]
    assert locked["hr_synced_at"] and locked["is_active"]
    assert locked["email"] == f"a@{mark}.kr"

    assert root.patch(url, json={"is_active": False}).is_success
    assert root.patch(url, json={"is_active": True}).is_success
    assert statuses([row(mark, 1, team=f"{mark} 가")], "") == ["changed"]
    assert saved(mark)["1"]["team"] == f"{mark} 가"


def test_빠진_직원은_확인한_사람만_퇴사_처리하고_중지한다(mark):
    rows = [row(mark, n, team=f"{mark} 가", position="팀원") for n in (1, 2, 3)]
    send(rows)
    root.post("/accounts", json=row(mark, 9))  # 직접 등록한 계정은 묻지 않는다
    before = saved(mark)
    result = send(rows[:1], "/preview").json()[1:]
    assert [(r["id"], r["status"], r["message"]) for r in result] == [
        (before[n]["id"], "missing", f"{mark} 가 · 팀원") for n in ("2", "3")
    ]
    ids = [before["2"]["id"], before["1"]["id"]]  # 1은 명단에 있어 처리하지 않는다
    body = {"rows": rows[:1], "gone": ids}
    done = root.post("/accounts/import", json=body).json()
    assert [r["message"] for r in done[1:]] == ["퇴사 처리, 계정 중지", "그대로 둠"]
    after = saved(mark)
    assert {n: (a["is_active"], bool(a["left_at"])) for n, a in after.items()} == {
        "1": (True, False),
        "2": (False, True),
        "3": (True, False),
        "9": (True, False),
    }
    assert statuses(rows[:1]) == ["same", "missing"]  # 처리한 사람은 다시 묻지 않는다

    # 명단에 다시 나오면 켠다. 관리자가 따로 중지한 사람은 켜지 않는다
    root.patch(f"/accounts/{before['3']['id']}", json={"is_active": False})
    result = send(rows).json()
    assert [r["status"] for r in result] == ["same", "changed", "same"]
    assert "퇴사 처리 취소" in result[1]["message"]
    after = saved(mark)
    assert (after["2"]["is_active"], after["2"]["left_at"]) == (True, None)
    assert after["3"]["is_active"] is False


def test_퇴사_처리하면_그_직원의_키를_폐기한다(mark):
    rows = [row(mark, n, team=f"{mark} 가") for n in (1, 2, 3)]
    send(rows)
    ids = {n: account["id"] for n, account in saved(mark).items()}
    with connect() as conn:
        # 1은 남고, 2는 퇴사하고, 3은 빠졌지만 퇴사를 확인하지 않는다. None은 서비스의 키
        for owner in (ids["1"], ids["2"], ids["2"], ids["3"], None):
            conn.execute(
                "INSERT INTO api_keys (team_id, name, key_prefix, key_hash, account_id)"
                " SELECT id, %s, 'p', sha256(%s), %s FROM teams WHERE name = %s",
                (uuid.uuid4().hex, uuid.uuid4().bytes, owner, f"{mark} 가"),
            )
        # 꺼 둔 키도 함께 폐기해야 한다. 남겨 두면 다시 켤 수 있다
        conn.execute(
            "UPDATE api_keys SET disabled_at = now() WHERE id ="
            " (SELECT min(id) FROM api_keys WHERE account_id = %s)",
            (ids["2"],),
        )
    try:
        found = send(rows[:1], "/preview").json()[1:]
        assert [r["keys"] for r in found] == [2, 1]
        assert found[0]["message"] == f"{mark} 가 · Prism 키 2개"
        body = {"rows": rows[:1], "gone": [ids["2"]]}
        done = root.post("/accounts/import", json=body).json()[1:]
        assert [r["message"] for r in done] == [
            "퇴사 처리, 계정 중지, Prism 키 2개 폐기",
            "그대로 둠",
        ]
        send(rows)  # 퇴사를 취소해도 폐기한 키는 그대로다
        with connect() as conn:
            revoked = conn.execute(
                "SELECT account_id FROM api_keys WHERE revoked_at IS NOT NULL"
                " AND team_id = (SELECT id FROM teams WHERE name = %s)",
                (f"{mark} 가",),
            ).fetchall()
        assert revoked == [(ids["2"],)] * 2
    finally:
        with connect() as conn:
            conn.execute(
                "DELETE FROM api_keys WHERE team_id ="
                " (SELECT id FROM teams WHERE name = %s)",
                (f"{mark} 가",),
            )


def test_이름은_같은_사람인_것을_확인해야_바꾼다(mark):
    old = [row(mark, 1), row(mark, 2)]
    send(old)
    root.put(
        "/accounts/roles",
        json={"account_ids": [saved(mark)["1"]["id"]], "role": "auditor"},
    )
    before = saved(mark)
    rows = [row(mark, 1, name="김새봄"), row(mark, 2, name="이여름"), row(mark, 3)]
    found = send(rows, "/preview").json()
    assert [(r["id"], r["status"], r["old_name"], r["message"]) for r in found] == [
        (before["1"]["id"], "changed", "직원1", "이름 직원1 → 김새봄"),
        (before["2"]["id"], "changed", "직원2", "이름 직원2 → 이여름"),
        (None, "new", None, ""),
    ]

    # 한 명이라도 확인하지 않으면 아무것도 바꾸지 않는다
    body = {"rows": rows, "renamed": [before["1"]["id"]]}
    refused = root.post("/accounts/import", json=body)
    assert refused.status_code == 409
    assert refused.json()["detail"] == "이름이 바뀐 직원 확인 필요: 직원2"
    assert saved(mark) == before

    body["renamed"].append(before["2"]["id"])
    assert root.post("/accounts/import", json=body).is_success
    after = saved(mark)
    assert [after[n]["name"] for n in "123"] == ["김새봄", "이여름", "직원3"]
    kept = ("id", "role", "email", "team")
    assert [after["1"][k] for k in kept] == [before["1"][k] for k in kept]
    assert statuses(rows) == ["same"] * 3


def test_퇴사_처리는_콘솔에서_되돌릴_수_있다(mark):
    send([row(mark, 1), row(mark, 2)])
    account = saved(mark)["2"]["id"]
    root.post("/accounts/import", json={"rows": [row(mark, 1)], "gone": [account]})
    back = root.patch(f"/accounts/{account}", json={"is_active": True}).json()
    assert (back["is_active"], back["left_at"]) == (True, None)


def test_팀은_조직_코드로_먼저_찾는다(mark):
    chart = {"rows": [{"code": f"{mark}-A", "name": f"{mark} 가"}]}
    assert root.post("/teams/import", json=chart).is_success
    moved = row(mark, 1, team_code=f"{mark}-A", team="옛날 이름")
    assert statuses([moved], "") == ["new"]
    account = saved(mark)["1"]
    assert account["team"] == f"{mark} 가"
    assert statuses([row(mark, 1, team_code="없는코드", team=f"{mark} 가")]) == [
        "error"
    ]

    limit = f"/teams/{account['team_id']}/employees/{account['id']}/limit"
    assert root.put(limit, json={"monthly_limit_usd": "12.5"}).is_success
    [result] = send([row(mark, 1, team=f"{mark} 나")], "/preview").json()
    assert result["needs_check"] and "따로 정한 한도 $12.5 유지" in result["message"]
    assert not send([moved], "/preview").json()[0]["needs_check"]
