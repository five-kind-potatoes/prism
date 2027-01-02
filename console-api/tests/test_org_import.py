"""조직도 올리기를 실제 DB로 테스트한다. 만든 것은 끝날 때 지운다."""

import os
import uuid

import pytest
from fastapi.testclient import TestClient

from app.db import connect
from app.main import app
from app.org_import import MAX_ROWS

root = TestClient(app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"})


@pytest.fixture
def mark():
    """시험마다 다른 글자. 조직 이름 앞에 붙이고 끝나면 지운다."""
    mark = f"test-{uuid.uuid4().hex[:8]}"
    yield mark
    with connect() as conn:
        conn.execute(
            "UPDATE teams SET parent_id = NULL WHERE name LIKE %s", (mark + "%",)
        )
        conn.execute("DELETE FROM teams WHERE name LIKE %s", (mark + "%",))
        conn.execute("DELETE FROM admin_actions WHERE details LIKE %s", (f"%{mark}%",))


def send(mark, orgs, path="", gone=()):
    """orgs는 (코드, 이름, 위 조직 코드)다. 이름을 비우면 코드와 같다."""
    rows = [
        {
            "code": mark + code,
            "name": f"{mark}{name or code}",
            "parent": parent and mark + parent,
        }
        for code, name, parent in orgs
    ]
    return root.post(f"/teams/import{path}", json={"rows": rows, "gone": list(gone)})


def results(mark, orgs, path="/preview", gone=()):
    response = send(mark, orgs, path, gone)
    assert response.status_code == 200, response.text
    return response.json()


def statuses(mark, orgs, path="/preview"):
    return [result["status"] for result in results(mark, orgs, path)]


def find(mark):
    """이름마다 저장된 조직"""
    return {
        team["name"].removeprefix(mark): team
        for team in root.get("/teams").json()
        if team["name"].startswith(mark)
    }


def saved(mark):
    teams = find(mark)
    names = {team["id"]: name for name, team in teams.items()}
    return {name: names.get(team["parent_id"]) for name, team in teams.items()}


def test_조직을_등록하고_이은_뒤_다시_올리면_그대로다(mark):
    # 위 조직이 파일의 아래쪽에 있어도 된다
    chart = [("3", "인사팀", "2"), ("2", "본부", "1"), ("1", "회사", "")]
    assert statuses(mark, chart) == ["new"] * 3
    assert saved(mark) == {}  # 미리 보기는 아무것도 바꾸지 않는다
    assert statuses(mark, chart, "") == ["new"] * 3
    assert saved(mark) == {"인사팀": "본부", "본부": "회사", "회사": None}
    assert statuses(mark, chart, "") == ["same"] * 3


def test_이름이_바뀌어도_코드가_같으면_같은_조직이다(mark):
    send(mark, [("1", "회사", ""), ("2", "인사팀", "1"), ("3", "총무팀", "1")])
    before = find(mark)
    chart = [("1", "회사", ""), ("2", "총무팀", "1"), ("3", "피플팀", "2")]
    found = results(mark, chart, "")
    assert [(r["status"], r["needs_check"]) for r in found] == [
        ("same", False),
        ("changed", False),  # 이름만 바뀌면 예산은 맞다
        ("changed", True),
    ]
    assert found[1]["message"] == f"이름 {mark}인사팀 → {mark}총무팀"
    assert f"위 조직 {mark}회사 → {mark}총무팀" in found[2]["message"]
    after = find(mark)
    assert after["총무팀"]["id"] == before["인사팀"]["id"]
    assert after["피플팀"]["id"] == before["총무팀"]["id"]
    assert saved(mark) == {"회사": None, "총무팀": "회사", "피플팀": "총무팀"}
    # 이름과 위아래를 한 번에 서로 바꿀 수도 있다
    swapped = [("1", "회사", ""), ("3", "총무팀", "1"), ("2", "피플팀", "3")]
    assert statuses(mark, swapped, "") == ["same", "changed", "changed"]
    assert saved(mark) == {"회사": None, "총무팀": "회사", "피플팀": "총무팀"}


def test_빠진_조직은_확인한_것만_없어진_조직으로_표시한다(mark):
    chart = [("1", "회사", ""), ("2", "가", "1"), ("3", "나", "1")]
    send(mark, chart)
    root.post("/teams", json={"name": f"{mark}직접 등록"})
    gone = find(mark)["나"]["id"]
    left = results(mark, chart[:2])[2:]
    # 직접 등록한 조직은 묻지 않는다
    assert [(r["id"], r["status"], r["code"]) for r in left] == [
        (gone, "missing", mark + "3")
    ]
    assert results(mark, chart[:2], "")[2]["message"] == "그대로 둠"
    assert find(mark)["나"]["closed_at"] is None
    # 파일에 있는 조직의 번호를 보내도 표시하지 않는다
    results(mark, chart[:2], "", [gone, find(mark)["가"]["id"]])
    assert find(mark)["나"]["closed_at"] and find(mark)["가"]["closed_at"] is None
    assert statuses(mark, chart[:2]) == ["same"] * 2  # 한 번 처리하면 다시 묻지 않는다
    # 다시 올리면 되살아나고, 없어진 조직은 지울 수 있다
    assert "다시 사용" in results(mark, chart, "")[2]["message"]
    assert find(mark)["나"]["closed_at"] is None
    assert root.delete(f"/teams/{gone}").status_code == 409
    results(mark, chart[:2], "", [gone])
    assert root.delete(f"/teams/{gone}").status_code == 204


def test_새_조직이_없어진_조직의_이름을_이어받는다(mark):
    send(mark, [("1", "회사", ""), ("2", "인사팀", "1")])
    old = find(mark)["인사팀"]["id"]
    chart = [("1", "회사", ""), ("9", "인사팀", "1")]
    assert statuses(mark, chart) == ["same", "new", "missing"]
    results(mark, chart, "", [old])
    teams = find(mark)
    assert teams["인사팀"]["id"] != old
    assert teams[f"인사팀 ({mark}2)"]["id"] == old


def test_한_줄이라도_틀리면_아무것도_바꾸지_않는다(mark):
    send(mark, [("1", "회사", ""), ("2", "본부", "1")])
    keep = [("1", "회사", ""), ("2", "본부", "1")]
    wrong = {
        "코드 중복": [*keep, ("3", "가", ""), ("3", "나", "")],
        "이름 중복": [*keep, ("3", "가", ""), ("4", "가", "")],
        "자신": [*keep, ("3", "가", "3")],
        "없는 위 조직": [*keep, ("3", "가", "8")],
        "물고 도는 조직": [("1", "회사", "2"), ("2", "본부", "1")],
        "긴 이름": [*keep, ("3", "x" * 101, "")],
        "띄어 쓴 코드": [*keep, ("3 3", "가", "")],
        "긴 코드": [*keep, ("3" * 51, "가", "")],
    }
    for name, chart in wrong.items():
        assert "error" in statuses(mark, chart), name
        assert send(mark, [*chart, ("7", "새 팀", "2")]).status_code == 409, name
    # 물고 도는 줄 아래에 붙은 조직은 틀리지 않았다
    loop = [*keep, ("3", "가", "4"), ("4", "나", "3"), ("5", "다", "3")]
    assert statuses(mark, loop)[2:] == ["error", "error", "new"]
    assert saved(mark) == {"회사": None, "본부": "회사"}
    empty = {"rows": [{"code": "", "name": f"{mark}가"}]}
    assert root.post("/teams/import", json=empty).status_code == 409


def test_줄_수와_권한을_확인한다(mark):
    assert root.post("/teams/import", json={"rows": []}).status_code == 422
    many = [(str(i), "", "") for i in range(MAX_ROWS + 1)]
    assert send(mark, many, "/preview").status_code == 422
    assert TestClient(app).post("/teams/import", json={}).status_code == 401


def test_파일로_받은_조직은_파일로만_바꾼다(mark, set_rules):
    made = root.post("/teams", json={"name": f"{mark}회사"}).json()
    other = root.post("/teams", json={"name": f"{mark}직접 등록"}).json()
    # 코드가 없던 조직은 처음 한 번만 이름으로 찾는다
    chart = [("1", "회사", "")]
    [result] = results(mark, chart)
    assert result["status"] == "changed"
    assert result["message"] == f"조직 코드 {mark}1 연결, 이제 파일로만 변경"
    assert statuses(mark, chart, "") == ["changed"]
    assert statuses(mark, chart) == ["same"]
    assert find(mark)["회사"]["id"] == made["id"]

    url = f"/teams/{made['id']}"
    assert root.patch(url, json={"name": f"{mark}새 이름"}).status_code == 409
    assert root.put(f"{url}/parent", json={"parent_id": other["id"]}).status_code == 409
    assert root.delete(url).status_code == 409
    assert saved(mark) == {"회사": None, "직접 등록": None}

    # 위 조직은 파일에 없는 조직도 전사 정책을 따르고, 이름은 계속 바꿀 수 있다
    url = f"/teams/{other['id']}"
    body = {"parent_id": made["id"]}
    assert root.put(f"{url}/parent", json=body).status_code == 409
    set_rules(can_edit_budget=True, can_edit_org=True)
    assert root.put(f"{url}/parent", json={"parent_id": made["id"]}).is_success
    assert root.patch(url, json={"name": f"{mark}새 이름"}).is_success
    assert root.delete(url).status_code == 204
    # 예산과 한도는 인사 정보가 아니라 바꿀 수 있다
    limits = {"monthly_budget_usd": "10"}
    assert root.patch(f"/teams/{made['id']}/limits", json=limits).is_success
