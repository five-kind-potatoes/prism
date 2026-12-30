"""가드레일 저장을 실제 DB로 테스트한다. 테스트가 만든 것은 끝날 때 지운다."""

import json
import os
import uuid
from datetime import timedelta

import httpx2
import pytest
from fastapi.testclient import TestClient

from app import gateway
from app.auth import COOKIES
from app.db import connect
from app.main import app

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)
PHONE = {"name": "전화번호", "built_in": "phone", "method": "shape", "action": "mask"}
WORD = {
    "name": "금지어",
    "method": "word",
    "find_values": ["한빛상사", "인수합병"],
    "skip_values": ["한빛상사 홈페이지"],
    "action": "block",
    "message": "금지어 삭제 후 다시 질문",
}


@pytest.fixture
def new():
    """가드레일을 만들어 돌려주는 함수"""
    made = []

    def new(*items):
        name = f"시험-{uuid.uuid4().hex[:12]}"
        response = client.post("/guardrails", json={"name": name, "items": items})
        assert response.status_code == 201, response.text
        made.append(response.json()["id"])
        return response.json()

    yield new
    with connect() as conn:
        conn.execute("DELETE FROM guardrails WHERE id = ANY(%s)", (made,))
        conn.execute(
            "DELETE FROM guardrail_changes WHERE guardrail_id = ANY(%s)", (made,)
        )


def save(guardrail, reason="시험", **change):
    items = [
        {k: v for k, v in item.items() if k != "week"} for item in guardrail["items"]
    ]
    body = {
        "name": guardrail["name"],
        "version": guardrail["version"],
        "items": items,
        "reason": reason,
    }
    return client.put(f"/guardrails/{guardrail['id']}", json=body | change)


def stored(guardrail):
    return next(
        (g for g in client.get("/guardrails").json() if g["id"] == guardrail["id"]),
        None,
    )


def changes(guardrail):
    return [
        c
        for c in client.get("/guardrails/changes").json()
        if c["guardrail_id"] == guardrail["id"]
    ]


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/guardrails"),
        ("GET", "/guardrails/changes"),
        ("POST", "/guardrails"),
        ("PUT", "/guardrails/1"),
        ("DELETE", "/guardrails/1"),
    ],
)
def test_로그인하지_않으면_거부한다(method, path):
    assert TestClient(app).request(method, path, json={}).status_code == 401


def test_콘솔_권한을_받은_직원도_쓸_수_없다():
    token = "guardrail-test"
    with connect() as conn:
        account = conn.execute(
            "INSERT INTO login_accounts (employee_no, name) VALUES (%s, '시험')"
            " RETURNING id",
            (f"test-{uuid.uuid4()}",),
        ).fetchone()[0]
        conn.execute(
            "INSERT INTO console_permissions VALUES (%s, 'model.view', NULL)",
            (account,),
        )
        conn.execute(
            "INSERT INTO login_sessions"
            " VALUES (sha256(%s::bytea), %s, 'console', now() + %s)",
            (token.encode(), account, timedelta(hours=1)),
        )
    try:
        employee = TestClient(app, cookies={COOKIES["console"]: token})
        assert employee.get("/models").status_code == 200
        assert employee.get("/guardrails").status_code == 403
        assert employee.delete("/guardrails/1").status_code == 403
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM login_accounts WHERE id = %s", (account,))


def test_만든_가드레일이_DB에_남는다(new):
    made = new(PHONE, WORD)
    assert stored(made) == made
    assert [i["name"] for i in made["items"]] == ["전화번호", "금지어"]
    assert made["items"][1]["find_values"] == ["한빛상사", "인수합병"]
    again = client.post("/guardrails", json={"name": made["name"]})
    assert again.status_code == 409


def test_고치면_항목_번호는_그대로이고_사유가_남는다(new):
    made = new(PHONE, WORD)
    phone, word = ({k: v for k, v in i.items() if k != "week"} for i in made["items"])
    word["action"] = "log"
    word["find_values"].append("구조조정")
    mail = {"name": "이메일", "built_in": "email", "method": "shape", "action": "mask"}
    saved = save(made, "협력사 요청", items=[word, mail])
    assert saved.status_code == 200, saved.text
    after = stored(made)
    assert after == saved.json()
    assert after["version"] == made["version"] + 1
    assert after["items"][0]["id"] == word["id"]
    assert after["items"][0]["find_values"] == ["한빛상사", "인수합병", "구조조정"]
    assert phone["id"] not in [i["id"] for i in after["items"]]

    last, first = changes(made)
    assert last["summary"] == "이메일 추가, 전화번호 빼기, 금지어 변경"
    assert last["reason"] == "협력사 요청"
    assert last["name"] == "관리자 토큰"
    assert first["summary"] == "새로 만듦"


def test_먼저_저장한_사람이_있으면_덮어쓰지_않는다(new):
    made = new(PHONE)
    assert save(made, name=made["name"][:-1]).status_code == 200
    late = save(made, items=[])
    assert late.status_code == 409 and "다른 관리자" in late.json()["detail"]
    assert len(stored(made)["items"]) == 1


def test_항목끼리_이름을_맞바꿀_수_있다(new):
    made = new(WORD, WORD | {"name": "거래처"})
    a, b = ({k: v for k, v in i.items() if k != "week"} for i in made["items"])
    a["name"], b["name"] = b["name"], a["name"]
    assert save(made, items=[a, b]).status_code == 200
    assert [i["name"] for i in stored(made)["items"]] == ["거래처", "금지어"]


def test_사유가_없거나_바뀐_것이_없으면_저장하지_않는다(new):
    made = new(PHONE)
    assert save(made, "  ", name="다른 이름").status_code == 422
    assert save(made).status_code == 400
    assert stored(made) == made


def test_다른_가드레일의_항목은_가져올_수_없다(new):
    made, other = new(PHONE), new(WORD)
    items = [{k: v for k, v in i.items() if k != "week"} for i in other["items"]]
    assert save(made, items=items).status_code == 400
    assert stored(other) == other


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"method": "shape", "find_values": ["AB-1"]}, "숫자 포함 4자"),
        ({"method": "shape", "find_values": ["한국-1234", "ABCD"]}, "숫자 포함 4자"),
        ({"find_values": ["가"]}, "두 글자"),
        ({"find_values": []}, "찾을 내용"),
        ({"method": "regex", "find_values": ["PRJ-["]}, "정규식 오류"),
        ({"method": "regex", "find_values": ["[0-9]*"]}, "빈 글"),
        ({"method": "regex", "find_values": ["(?=A)A"]}, "사용 불가"),
        ({"method": "regex", "find_values": [r"(A)\1"]}, "사용 불가"),
        ({"method": "regex", "find_values": ["A{1001}"]}, "사용 불가"),
        ({"method": "regex", "find_values": ["A++"]}, "사용 불가"),
        ({"method": "regex", "find_values": ["(A)(?(1)B|C)"]}, "사용 불가"),
        ({"method": "ai", "find_values": ["짧음"]}, "8자"),
        (
            {
                "method": "ai",
                "find_values": ["합격 여부를 묻는 질문"],
                "action": "mask",
            },
            "가리기 불가",
        ),
        ({"extra_examples": ["1577-9999"]}, "기본 제공"),
        (PHONE | {"name": "번호"}, "이름 변경"),
        (PHONE | {"name": "전화번호", "extra_examples": ["12"]}, "숫자 포함"),
    ],
)
def test_찾을_수_없는_항목은_거절한다(change, message):
    item = WORD | change
    if "built_in" in change:
        item["find_values"] = []
    name = f"시험-{uuid.uuid4().hex[:12]}"
    refused = client.post("/guardrails", json={"name": name, "items": [item]})
    assert refused.status_code == 400 and message in refused.json()["detail"]
    assert name not in [g["name"] for g in client.get("/guardrails").json()]


def test_이름이_같은_항목과_쓸_수_없는_글자는_거절한다():
    same = client.post("/guardrails", json={"name": "시험-겹침", "items": [WORD, WORD]})
    assert same.status_code == 400
    bad = WORD | {"find_values": ["한빛\x00상사"]}
    assert (
        client.post(
            "/guardrails", json={"name": "시험-글자", "items": [bad]}
        ).status_code
        == 422
    )


def test_지우면_항목도_지우고_기록은_남긴다(new):
    made = new(WORD)
    assert client.delete(f"/guardrails/{made['id']}").status_code == 204
    assert stored(made) is None
    assert client.delete(f"/guardrails/{made['id']}").status_code == 404
    assert changes(made)[0]["summary"] == "삭제"
    assert changes(made)[0]["guardrail"] == made["name"]


@pytest.fixture
def answer(monkeypatch):
    """게이트웨이 대신 정해진 답을 돌려준다. 받은 요청은 sent에 담는다."""
    sent = []

    def answer(status, body):
        def post(url, **options):
            sent.append((url, options))
            return httpx2.Response(status, json=body)

        monkeypatch.setattr(gateway, "GATEWAY_URL", "http://gateway")
        monkeypatch.setattr(gateway, "PRISM_KEY", "test-key")
        monkeypatch.setattr(gateway.httpx2, "post", post)
        return sent

    return answer


def last_action():
    with connect() as conn:
        return conn.execute("SELECT max(id) FROM admin_actions").fetchone()[0]


def test_문장_시험은_게이트웨이가_하고_기록하지_않는다(answer):
    reply = {
        "result": "mask",
        "parts": [{"text": "010-1234-5678", "item": 0}],
        "sent": "[전화번호_1]",
        "message": "",
    }
    sent = answer(200, reply)
    before = last_action()
    trial = {"text": "010-1234-5678", "items": [PHONE]}
    response = client.post("/guardrails/try", json=trial)
    assert response.status_code == 200 and response.json() == reply
    assert last_action() == before
    url, options = sent[0]
    assert url == "http://gateway/v1/guardrails/try"
    assert options["headers"]["Authorization"] == "Bearer test-key"
    assert options["json"]["items"][0]["built_in"] == "phone"
    assert "id" not in options["json"]["items"][0]

    wrong = trial | {"items": [WORD | {"find_values": ["가"]}]}
    assert client.post("/guardrails/try", json=wrong).status_code == 400
    assert TestClient(app).post("/guardrails/try", json=trial).status_code == 401


def chat(content):
    return {"choices": [{"message": {"content": content}}]}


def test_AI_추천은_항목_이름만_보낸다(answer):
    tip = {
        "criteria": "특정 직원의 연봉을 묻는 질문",
        "exclude": "제도 설명",
        "message": "",
    }
    sent = answer(200, chat(f"```json\n{json.dumps(tip, ensure_ascii=False)}\n```"))
    response = client.post("/guardrails/suggest", json={"name": "연봉"})
    assert response.status_code == 200 and response.json() == tip
    body = sent[0][1]["json"]
    assert body["model"] == "prism-fast"
    assert body["messages"][-1]["content"] == "검사 항목의 이름: 연봉"


@pytest.mark.parametrize(
    ("status", "reply", "expected"),
    [
        (200, chat("추천할 수 없습니다"), 502),
        (200, chat(None), 502),
        (200, chat('{"criteria": "짧음"}'), 502),
        (401, {"error": {"message": "키가 틀림"}}, 503),
        (400, {"error": {"message": "금지어가 있어"}}, 400),
        (500, {}, 502),
    ],
)
def test_AI_추천이_실패하면_이유를_알린다(answer, status, reply, expected):
    answer(status, reply)
    response = client.post("/guardrails/suggest", json={"name": "연봉"})
    assert response.status_code == expected and response.json()["detail"]


def test_콘솔용_키가_없으면_알린다(monkeypatch):
    monkeypatch.setattr(gateway, "PRISM_KEY", "")
    response = client.post("/guardrails/suggest", json={"name": "연봉"})
    assert response.status_code == 503 and "키" in response.json()["detail"]


def test_7일_건수에_직접_만든_항목과_기록만_한_것도_센다(new):
    name = f"단어-{uuid.uuid4().hex[:8]}"
    made = new(PHONE, WORD | {"name": name})
    ids = [uuid.uuid4() for _ in range(3)]
    rows = [
        (ids[0], json.dumps({name: 2}), None, 1),
        (ids[1], None, json.dumps({name: 1}), 2),
        (ids[2], json.dumps({name: 1}), None, 8),
    ]
    with connect() as conn:
        for request_id, personal, logged, days in rows:
            conn.execute(
                """
                INSERT INTO request_logs (id, team_id, api_key_id, model_alias,
                    is_streaming, status_code, latency_ms, personal_info, logged_info,
                    created_at)
                SELECT %s, team_id, id, 'test', false, 200, 1, %s::jsonb, %s::jsonb,
                    now() - make_interval(days => %s)
                FROM api_keys ORDER BY id LIMIT 1
                """,
                (request_id, personal, logged, days),
            )
    try:
        assert stored(made)["items"][1]["week"] == 2
        log = client.get(f"/requests/{ids[1]}").json()
        assert log["logged_info"] == {name: 1} and log["personal_info"] is None
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM request_logs WHERE id = ANY(%s)", (ids,))
