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


def send(mark, pairs, path=""):
    rows = [
        {"name": f"{mark}{name}", "parent": parent and f"{mark}{parent}"}
        for name, parent in pairs
    ]
    return root.post(f"/teams/import{path}", json={"rows": rows})


def statuses(mark, pairs, path="/preview"):
    response = send(mark, pairs, path)
    assert response.status_code == 200, response.text
    return [result["status"] for result in response.json()]


def saved(mark):
    teams = {team["id"]: team for team in root.get("/teams").json()}
    return {
        team["name"].removeprefix(mark): team["parent_id"]
        and teams[team["parent_id"]]["name"].removeprefix(mark)
        for team in teams.values()
        if team["name"].startswith(mark)
    }


def test_조직을_등록하고_이은_뒤_다시_올리면_그대로다(mark):
    # 위 조직이 파일의 아래쪽에 있어도 된다
    chart = [("인사팀", "본부"), ("본부", "회사"), ("회사", "")]
    assert statuses(mark, chart) == ["new"] * 3
    assert saved(mark) == {}  # 미리 보기는 아무것도 바꾸지 않는다
    assert statuses(mark, chart, "") == ["new"] * 3
    assert saved(mark) == {"인사팀": "본부", "본부": "회사", "회사": None}
    assert statuses(mark, chart, "") == ["same"] * 3


def test_있는_조직은_위_조직만_바꾸고_파일에_없으면_그대로_둔다(mark):
    send(mark, [("회사", ""), ("가", "회사"), ("나", "회사"), ("팀", "가")])
    result = send(mark, [("팀", "나"), ("가", "")])
    assert [r["message"] for r in result.json()] == [
        f"위 조직 {mark}가 → {mark}나",
        f"위 조직 {mark}회사 → 없음",
    ]
    assert saved(mark) == {"회사": None, "가": None, "나": "회사", "팀": "나"}
    # 한 번에 올리면 위아래를 서로 바꿀 수도 있다
    assert statuses(mark, [("나", "팀"), ("팀", "회사")], "") == ["changed"] * 2
    assert saved(mark)["나"] == "팀"


def test_한_줄이라도_틀리면_아무것도_바꾸지_않는다(mark):
    send(mark, [("회사", ""), ("본부", "회사")])
    wrong = {
        "중복": [("팀", ""), ("팀", "본부")],
        "자신": [("팀", "팀")],
        "없는 위 조직": [("팀", "없음")],
        "물고 도는 조직": [("회사", "본부")],
        "빈 이름": [("x" * 101, "")],
    }
    for name, chart in wrong.items():
        assert "error" in statuses(mark, chart), name
        assert send(mark, [("새 팀", "본부"), *chart]).status_code == 409, name
    # 물고 도는 줄 아래에 붙은 조직은 틀리지 않았다
    loop = [("가", "나"), ("나", "가"), ("다", "가")]
    assert statuses(mark, loop) == ["error", "error", "new"]
    assert saved(mark) == {"회사": None, "본부": "회사"}


def test_줄_수와_권한을_확인한다(mark):
    assert root.post("/teams/import", json={"rows": []}).status_code == 422
    many = [(str(i), "") for i in range(MAX_ROWS + 1)]
    assert send(mark, many, "/preview").status_code == 422
    assert TestClient(app).post("/teams/import", json={}).status_code == 401
