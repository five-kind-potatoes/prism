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
        row(mark, 9, name="다른 사람"),
    ):
        assert statuses([good, bad]) == ["new", "error"], bad
        assert send([good, bad]).status_code == 409
    assert statuses([good, good]) == ["error", "error"]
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
    assert root.post(f"{url}/reset-password").is_success
    assert statuses([row(mark, 1, team=f"{mark} 가")], "") == ["changed"]
    assert saved(mark)["1"]["team"] == f"{mark} 가"
