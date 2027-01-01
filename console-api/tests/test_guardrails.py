"""가드레일 저장을 실제 DB로 테스트한다. 테스트가 만든 것은 끝날 때 지운다."""

import json
import os
import uuid
from datetime import timedelta

import httpx2
import pytest
from fastapi.testclient import TestClient

from app import gateway, guardrails
from app.auth import COOKIES
from app.db import connect
from app.main import app

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)
PHONE = {"name": "전화번호", "built_in": "phone", "method": "shape"}
WORD = {
    "name": "금지어",
    "method": "word",
    "find_values": ["한빛상사", "인수합병"],
    "skip_values": ["한빛상사 홈페이지"],
}

# 기본 제공 항목은 찾는 규칙이 코드에 있어 값이 없다
READY = {"method": "shape", "find_values": [], "skip_values": []}


def only(name):
    """다른 자료와 겹치지 않는 이름"""
    return f"{name}-{uuid.uuid4().hex[:8]}"


@pytest.fixture
def made():
    """시험에서 만든 가드레일과 항목. 끝나면 지운다."""
    made = {"guardrails": [], "guardrail_items": []}
    with connect() as conn:
        last = conn.execute(
            "SELECT COALESCE(max(id), 0) FROM guardrail_changes"
        ).fetchone()[0]
    yield made
    with connect() as conn:
        for table, ids in made.items():
            conn.execute(f"DELETE FROM {table} WHERE id = ANY(%s)", (ids,))
        conn.execute("DELETE FROM guardrail_changes WHERE id > %s", (last,))


@pytest.fixture
def new_item(made):
    def new_item(**change):
        item = WORD | {"name": only("단어")} | change
        response = client.post("/guardrails/items", json={"items": [item]})
        assert response.status_code == 201, response.text
        made["guardrail_items"].append(response.json()[0]["id"])
        return response.json()[0]

    return new_item


@pytest.fixture
def new(made):
    """항목과 처리의 짝을 담은 가드레일을 만드는 함수"""

    def new(*members):
        items = [{"id": item["id"], "action": action} for item, action in members]
        response = client.post(
            "/guardrails", json={"name": only("시험"), "items": items}
        )
        assert response.status_code == 201, response.text
        made["guardrails"].append(response.json()["id"])
        return response.json()

    return new


def built_in(kind):
    return next(
        item
        for item in client.get("/guardrails/items").json()
        if item["built_in"] == kind
    )


def save(guardrail, reason="시험", **change):
    body = {k: guardrail[k] for k in ("name", "version", "items")} | {"reason": reason}
    return client.put(f"/guardrails/{guardrail['id']}", json=body | change)


def save_item(item, reason="시험", **change):
    body = {k: v for k, v in item.items() if k not in ("id", "week", "is_off")}
    return client.put(
        f"/guardrails/items/{item['id']}", json=body | {"reason": reason} | change
    )


def stored(row, path="/guardrails"):
    return next((r for r in client.get(path).json() if r["id"] == row["id"]), None)


def stored_item(item):
    return stored(item, "/guardrails/items")


def last_change():
    return client.get("/guardrails/changes").json()[0]


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/guardrails"),
        ("GET", "/guardrails/changes"),
        ("GET", "/guardrails/items"),
        ("POST", "/guardrails"),
        ("POST", "/guardrails/items"),
        ("PUT", "/guardrails/items/1"),
        ("DELETE", "/guardrails/items?id=1"),
        ("PUT", "/guardrails/1"),
        ("DELETE", "/guardrails/1"),
    ],
)
def test_로그인하지_않으면_거부한다(method, path):
    assert TestClient(app).request(method, path, json={}).status_code == 401


def test_콘솔_역할을_받은_직원도_쓸_수_없다():
    token = "guardrail-test"
    with connect() as conn:
        account = conn.execute(
            "INSERT INTO login_accounts (employee_no, name) VALUES (%s, '시험')"
            " RETURNING id",
            (f"test-{uuid.uuid4()}",),
        ).fetchone()[0]
        team = conn.execute(
            "INSERT INTO teams (name) VALUES (%s) RETURNING id", (only("팀"),)
        ).fetchone()[0]
        conn.execute(
            "INSERT INTO console_roles VALUES (%s, %s, 'developer')", (account, team)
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
            conn.execute("DELETE FROM teams WHERE id = %s", (team,))


def test_항목_하나를_여러_가드레일에_담는다(new, new_item):
    phone, word = built_in("phone"), new_item()
    first = new((phone, "mask"), (word, "block"))
    second = new((word, "log"))
    assert stored(first) == first and stored(second) == second
    assert [i["id"] for i in first["items"]] == [phone["id"], word["id"]]
    assert second["items"] == [{"id": word["id"], "action": "log"}]
    assert client.post("/guardrails", json={"name": first["name"]}).status_code == 409

    values = [*word["find_values"], "구조조정"]
    saved = save_item(word, "협력사 요청", find_values=values)
    assert saved.status_code == 200, saved.text
    assert stored_item(word) == saved.json()
    assert saved.json()["find_values"] == values
    assert saved.json()["version"] == word["version"] + 1
    assert stored(first) == first, "처리는 가드레일마다 그대로다"
    change = last_change()
    assert change["summary"] == f"{word['name']} 변경: 찾는 규칙"
    assert change["guardrail"] == "검사 대상" and change["guardrail_id"] is None
    assert (change["reason"], change["name"]) == ("협력사 요청", "관리자 토큰")


def test_기본_제공_항목은_담지_않아도_보인다():
    names = [i["name"] for i in client.get("/guardrails/items").json()]
    assert names[:2] == ["주민등록번호", "여권번호"]
    assert {"여권번호", "운전면허번호"} <= set(names)


def test_카테고리를_고르고_바꾼다(new_item):
    assert built_in("password")["category"] == "인증정보"
    item = new_item()
    assert item["category"] == "회사 정보"
    saved = save_item(item, "분류 정리", category="금융정보")
    assert saved.status_code == 200, saved.text
    assert stored_item(item)["category"] == "금융정보"
    assert save_item(saved.json(), "없는 분류", category="기타").status_code == 422


def test_시스템_프롬프트는_AI_판단에만_저장한다(new_item):
    item = new_item(method="ai", find_values=["합격 여부를 묻는 질문"])
    assert item["system_prompt"] == ""
    saved = save_item(item, system_prompt="기준: {판단 기준}\n답은 하나만").json()
    assert stored_item(saved)["system_prompt"] == "기준: {판단 기준}\n답은 하나만"
    assert last_change()["summary"].endswith("변경: 시스템 프롬프트")

    answer = save_item(new_item(), system_prompt="기준")
    assert answer.status_code == 400
    assert "AI 판단만" in answer.json()["detail"]


def test_만들면서_가드레일에_담는다(new, new_item):
    guardrail = new((new_item(), "mask"))
    item = new_item(guardrail_id=guardrail["id"])
    after = stored(guardrail)
    assert after["items"] == guardrail["items"] + [
        {"id": item["id"], "action": "block"}
    ]
    assert after["version"] == guardrail["version"] + 1
    assert last_change()["guardrail"] == guardrail["name"]
    assert last_change()["summary"] == f"{item['name']} 추가"

    lost = WORD | {"name": only("단어"), "guardrail_id": 2**60}
    response = client.post("/guardrails/items", json={"items": [lost]})
    assert response.status_code == 409
    assert lost["name"] not in {
        i["name"] for i in client.get("/guardrails/items").json()
    }


def test_가드레일을_고치면_사유가_남는다(new, new_item):
    word = new_item()
    phone, mail = built_in("phone"), built_in("email")
    made = new((phone, "mask"), (word, "block"))
    items = [
        {"id": word["id"], "action": "log"},
        {"id": mail["id"], "action": "mask"},
    ]
    saved = save(made, "협력사 요청", items=items)
    assert saved.status_code == 200, saved.text
    assert stored(made) == saved.json()
    assert saved.json()["version"] == made["version"] + 1
    assert saved.json()["items"] == items
    change = last_change()
    assert change["summary"] == f"이메일 추가, 전화번호 빼기, {word['name']} 변경"
    assert change["reason"] == "협력사 요청" and change["guardrail"] == made["name"]


def test_먼저_저장한_사람이_있으면_덮어쓰지_않는다(new, new_item):
    word = new_item()
    made = new((word, "block"))
    assert save(made, name=made["name"][:-1]).status_code == 200
    late = save(made, items=[])
    assert late.status_code == 409 and "다른 관리자" in late.json()["detail"]
    assert len(stored(made)["items"]) == 1
    assert save_item(word, skip_values=["먼저"]).status_code == 200
    late = save_item(word, skip_values=["늦게"])
    assert late.status_code == 409 and "다른 관리자" in late.json()["detail"]
    assert stored_item(word)["skip_values"] == ["먼저"]


def test_사유가_없거나_바뀐_것이_없으면_저장하지_않는다(new, new_item):
    word = new_item()
    made = new((word, "block"))
    assert save(made, "  ", name="다른 이름").status_code == 422
    assert save(made).status_code == 400
    assert save_item(word, "  ", skip_values=[]).status_code == 422
    assert save_item(word).status_code == 400
    assert stored(made) == made and stored_item(word) == word


def test_담을_수_없는_항목은_거절한다(new, new_item):
    word = new_item()
    made = new((word, "block"))
    member = {"id": word["id"], "action": "log"}
    assert save(made, items=[member, member]).status_code == 422
    assert save(made, items=[{"id": 2**62, "action": "log"}]).status_code == 409
    ai = new_item(method="ai", find_values=["합격 여부를 묻는 질문"])
    mask = save(made, items=[{"id": ai["id"], "action": "mask"}])
    assert mask.status_code == 400 and "가리기 불가" in mask.json()["detail"]
    assert stored(made) == made


WHY = {"params": {"reason": "정리"}}


def test_항목을_지우면_담은_가드레일에서도_빠진다(new, new_item):
    word, other = new_item(), new_item()
    made = new((word, "block"), (other, "log"))
    why = {"params": {"id": word["id"], "reason": "정리"}}
    assert (
        client.delete("/guardrails/items", params={"id": word["id"]}).status_code == 422
    ), "사유가 있어야 한다"
    assert client.delete("/guardrails/items", **why).status_code == 204
    assert stored_item(word) is None
    left = stored(made)
    assert left["items"] == [{"id": other["id"], "action": "log"}]
    assert left["version"] == made["version"] + 1
    library, guardrail = client.get("/guardrails/changes").json()[:2]
    assert library["summary"] == f"{word['name']} 삭제"
    assert guardrail["summary"] == f"{word['name']} 빼기"
    assert guardrail["guardrail"] == made["name"]
    assert library["reason"] == guardrail["reason"] == "정리"
    assert client.delete("/guardrails/items", **why).status_code == 404

    assert client.delete(f"/guardrails/{made['id']}").status_code == 422
    assert client.delete(f"/guardrails/{made['id']}", **WHY).status_code == 204
    assert stored(made) is None and stored_item(other) == other
    change = last_change()
    assert (change["summary"], change["reason"]) == ("삭제", "정리")


def test_여러_항목을_한_번에_지운다(new, new_item):
    words = sorted([new_item(), new_item()], key=lambda word: word["name"])
    made = new((words[0], "block"), (words[1], "log"))
    ids = [word["id"] for word in words]

    def drop(ids):
        params = {"id": ids, "reason": "정리"}
        return client.delete("/guardrails/items", params=params)

    assert drop([*ids, 2**60]).status_code == 404
    assert stored(made) == made and stored_item(words[0]) == words[0]
    assert drop(ids).status_code == 204
    left = stored(made)
    assert left["items"] == [] and left["version"] == made["version"] + 1
    library, guardrail = client.get("/guardrails/changes").json()[:2]
    names = [word["name"] for word in words]
    assert library["summary"] == ", ".join(f"{name} 삭제" for name in names)
    assert guardrail["summary"] == ", ".join(f"{name} 빼기" for name in names)


def test_기본_제공_항목도_지우고_다시_넣는다(made):
    license = built_in("license")
    with connect() as conn:
        members = conn.execute(
            "SELECT * FROM guardrail_members WHERE item_id = %s", (license["id"],)
        ).fetchall()
    why = {"params": {"id": license["id"], "reason": "정리"}}
    assert client.delete("/guardrails/items", **why).status_code == 204
    assert "운전면허번호" in client.get("/security").json()["off_checks"][0]
    fields = {
        k: v for k, v in license.items() if k not in ("id", "version", "week", "is_off")
    }
    again = client.post("/guardrails/items", json={"items": [fields]})
    assert again.status_code == 201, again.text
    assert last_change()["summary"] == "운전면허번호 추가"
    back = again.json()[0]
    assert {k: back[k] for k in fields} == fields
    twice = client.post("/guardrails/items", json={"items": [fields]})
    assert twice.status_code == 409
    with connect() as conn:
        for guardrail, _, position, action in members:
            conn.execute(
                "INSERT INTO guardrail_members VALUES (%s, %s, %s, %s)",
                (guardrail, back["id"], position, action),
            )


def test_무엇을_고쳤는지_칸_이름만_남긴다(new_item):
    word = new_item()
    saved = save_item(word, skip_values=["비밀 거래처"], find_values=["한빛"]).json()
    assert last_change()["summary"] == f"{word['name']} 변경: 찾는 규칙, 제외할 값"
    name = only("새이름")
    assert save_item(saved, name=name, category="금융정보").status_code == 200
    assert last_change()["summary"] == f"{word['name']} 변경: 이름({name}), 카테고리"


def test_기본_제공_항목은_예시만_더한다(new_item):
    passport = built_in("passport")
    assert save_item(passport, name="여권").status_code == 400
    assert save_item(passport, built_in=None).status_code == 400
    again = client.post("/guardrails/items", json={"items": [PHONE]})
    assert again.status_code == 409
    assert stored_item(passport) == passport
    word = new_item()
    assert save_item(word, method="regex", find_values=["A1"]).status_code == 400


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"method": "shape", "find_values": ["AB-1"]}, "숫자 포함 4자"),
        ({"method": "shape", "find_values": ["한국-1234", "ABCD"]}, "숫자 포함 4자"),
        ({"method": "shape", "find_values": ["1" * 101]}, "100자까지"),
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
        ({"extra_examples": ["1577-9999"]}, "기본 제공"),
    ],
)
def test_찾을_수_없는_항목은_거절한다(change, message):
    good, bad = WORD | {"name": only("단어")}, WORD | {"name": only("단어")} | change
    refused = client.post("/guardrails/items", json={"items": [good, bad]})
    assert refused.status_code == 400 and message in refused.json()["detail"]
    names = [i["name"] for i in client.get("/guardrails/items").json()]
    assert good["name"] not in names, "하나라도 틀리면 모두 만들지 않는다"


def test_이름이_같은_항목과_쓸_수_없는_글자는_거절한다(new_item):
    word = new_item()
    for items, status in [
        ([WORD, WORD], 400),
        ([WORD | {"name": word["name"]}], 409),
        ([WORD | {"find_values": ["한빛\x00상사"]}], 422),
    ]:
        response = client.post("/guardrails/items", json={"items": items})
        assert response.status_code == status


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
        "confidential": 0.4,
    }
    sent = answer(200, reply)
    before = last_action()
    trial = {"text": "010-1234-5678", "items": [PHONE | {"action": "mask"}]}
    response = client.post("/guardrails/try", json=trial)
    assert response.status_code == 200 and response.json() == reply
    assert last_action() == before
    url, options = sent[0]
    assert url == "http://gateway/v1/guardrails/try"
    assert options["headers"]["Authorization"] == "Bearer test-key"
    assert options["json"]["items"][0]["built_in"] == "phone"

    wrong = trial | {"items": [WORD | {"find_values": ["가"], "action": "log"}]}
    assert client.post("/guardrails/try", json=wrong).status_code == 400
    assert TestClient(app).post("/guardrails/try", json=trial).status_code == 401


def chat(content):
    return {"choices": [{"message": {"content": content}}]}


def ask(part="find", method="ai"):
    body = {"name": "연봉", "part": part, "method": method}
    return client.post("/guardrails/suggest", json=body)


@pytest.mark.parametrize(
    ("part", "method", "tip"),
    [
        ("find", "ai", {"find": ["직원의 연봉을 묻는 질문"], "skip": ["제도 설명"]}),
        ("find", "word", {"find": ["연봉", "성과급"], "skip": ["연봉 계산법"]}),
        ("find", "shape", {"find": ["EMP-12345"], "skip": []}),
        ("find", "regex", {"find": ["PRJ-[0-9]{4}"], "skip": []}),
        ("more", "shape", {"find": ["1588-1234"]}),
        ("skip", "word", {"skip": ["{값} 홈페이지"]}),
        ("skip", "ai", {"skip": ["제도 설명"]}),
        ("sentence", "word", {"sentences": ["{값} 알려줘", "인사말 써줘"]}),
    ],
)
def test_AI_추천은_항목_이름만_보낸다(answer, part, method, tip):
    sent = answer(200, chat(f"```json\n{json.dumps(tip, ensure_ascii=False)}\n```"))
    response = ask(part, method)
    assert response.status_code == 200, response.text
    assert response.json() == {"find": [], "skip": [], "sentences": []} | tip
    body = sent[0][1]["json"]
    assert body["model"] == "prism-local"
    assert body["messages"][-1]["content"] == "검사 항목의 이름: 연봉"


@pytest.mark.parametrize(
    ("part", "method", "tip"),
    [
        ("find", "ai", {"find": ["짧음"]}),
        ("find", "word", {"find": ["가"]}),
        ("find", "shape", {"find": ["번호"]}),
        ("find", "regex", {"find": ["(?=가)"]}),
        ("more", "shape", {"find": []}),
        ("skip", "word", {"skip": []}),
        ("skip", "ai", {"skip": ["{값} 홈페이지"]}),
        ("sentence", "word", {"sentences": ["값 없는 문장", "인사말 써줘"]}),
        ("sentence", "word", {"sentences": ["{값} 알려줘"]}),
    ],
)
def test_쓸_수_없는_AI_추천은_돌려주지_않는다(answer, part, method, tip):
    answer(200, chat(json.dumps(tip, ensure_ascii=False)))
    assert ask(part, method).status_code == 502


@pytest.mark.parametrize(
    ("status", "reply", "expected"),
    [
        (200, chat("추천할 수 없습니다"), 502),
        (200, chat(None), 502),
        (401, {"error": {"message": "키가 틀림"}}, 503),
        (400, {"error": {"message": "금지어가 있어"}}, 400),
        (500, {}, 502),
    ],
)
def test_AI_추천이_실패하면_이유를_알린다(answer, status, reply, expected):
    answer(status, reply)
    response = ask()
    assert response.status_code == expected and response.json()["detail"]


def test_사내_LLM이_꺼져_있으면_알린다(answer):
    sent = answer(503, {"error": {"message": "답할 수 있는 LLM이 없습니다"}})
    response = ask()
    assert response.status_code == 502 and "사내 LLM" in response.json()["detail"]
    assert len(sent) == 1, "다른 AI로 다시 보내지 않는다"


def test_기밀_질문은_기록만_할_수_있다(monkeypatch, new, new_item):
    monkeypatch.setattr(guardrails, "need_pii", lambda: None)
    item = new_item(**READY, name="기밀 질문", built_in="confidential")
    guardrail = new((item, "log"))
    for action in ("block", "mask"):
        items = [{"id": item["id"], "action": action}]
        assert save(guardrail, items=items).status_code == 400
    assert save_item(item, skip_values=["매출"]).status_code == 400


def test_이름과_주소는_찾는_서버가_켜져_있어야_담는다(monkeypatch, new, new_item):
    def health(status):
        def get(url, **_):
            return httpx2.Response(status, request=httpx2.Request("GET", url))

        monkeypatch.setattr(gateway.httpx2, "get", get)

    phone = built_in("phone")
    name = new_item(**READY, name="이름", built_in="name")
    guardrail = new((phone, "mask"))
    both = [{"id": i["id"], "action": "mask"} for i in (phone, name)]
    monkeypatch.setattr(gateway, "PII_URL", "")
    assert save(guardrail, items=both).status_code == 503
    assert built_in("name")["is_off"] and not built_in("phone")["is_off"]
    monkeypatch.setattr(gateway, "PII_URL", "http://pii")
    health(500)
    assert save(guardrail, items=both).status_code == 503
    assert not built_in("name")["is_off"], "꺼진 것과 두지 않은 것은 다르다"
    health(200)
    saved = save(guardrail, items=both)
    assert saved.status_code == 200
    health(500)
    both[0]["action"] = "log"
    saved = save(saved.json(), items=both)
    assert saved.status_code == 200, "이미 담았으면 다른 항목은 고칠 수 있다"
    assert save(saved.json(), items=both[:1]).status_code == 200, "빼는 것도 된다"


def test_콘솔용_키가_없으면_알린다(monkeypatch):
    monkeypatch.setattr(gateway, "PRISM_KEY", "")
    response = ask()
    assert response.status_code == 503 and "키" in response.json()["detail"]


def test_7일_건수에_직접_만든_항목과_기록만_한_것도_센다(new_item):
    word = new_item()
    name = word["name"]
    team = client.post("/teams", json={"name": only("팀")}).json()["id"]
    key = client.post(f"/teams/{team}/keys", json={"name": "챗봇"}).json()["id"]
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
                VALUES (%s, %s, %s, 'test', false, 200, 1, %s::jsonb, %s::jsonb,
                    now() - make_interval(days => %s))
                """,
                (request_id, team, key, personal, logged, days),
            )
    try:
        assert stored_item(word)["week"] == 2
        log = client.get(f"/requests/{ids[1]}").json()
        assert log["logged_info"] == {name: 1} and log["personal_info"] is None
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM request_logs WHERE id = ANY(%s)", (ids,))
            conn.execute("DELETE FROM api_keys WHERE id = %s", (key,))
            conn.execute("DELETE FROM services WHERE team_id = %s", (team,))
            conn.execute("DELETE FROM teams WHERE id = %s", (team,))


def test_변경_기록을_나눠_받아도_빠지지_않는다(new, new_item):
    new((new_item(), "block"))
    found = client.get("/guardrails/changes?limit=2").json()
    rest = client.get(f"/guardrails/changes?limit=1&before={found[0]['id']}").json()
    assert rest == found[1:]
