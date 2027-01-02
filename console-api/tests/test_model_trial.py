"""정책 화면의 모델 시험. 게이트웨이는 정해진 답으로 대신한다."""

import os

import httpx2
import pytest
from fastapi.testclient import TestClient

from app import gateway
from app.db import connect
from app.main import app

client = TestClient(
    app, headers={"Authorization": f"Bearer {os.environ['ADMIN_TOKEN']}"}
)
PHONE = {"name": "전화번호", "built_in": "phone", "method": "shape", "action": "mask"}


def guard(result, sent):
    return {
        "result": result,
        "parts": [{"text": "질문", "item": None}],
        "sent": sent,
        "message": "전송 차단" if result == "block" else "",
        "confidential": None,
    }


def chat(text, finish="stop"):
    return {"choices": [{"message": {"content": text}, "finish_reason": finish}]}


@pytest.fixture
def replies(monkeypatch):
    """주소마다 정해진 답을 돌려주고, 받은 요청을 차례로 담는다"""

    def replies(**by_path):
        sent = []

        def post(url, **options):
            sent.append((url, options["json"]))
            status, body, headers = by_path[url.rsplit("/", 1)[1]]
            return httpx2.Response(status, json=body, headers=headers)

        monkeypatch.setattr(gateway, "GATEWAY_URL", "http://gateway")
        monkeypatch.setattr(gateway, "PRISM_KEY", "test-key")
        monkeypatch.setattr(gateway.httpx2, "post", post)
        return sent

    return replies


def ask(model="prism-auto"):
    body = {"model": model, "text": "010-1234-5678 알려줘", "items": [PHONE]}
    return client.post("/policies/ask", json=body)


def last_action():
    with connect() as conn:
        return conn.execute("SELECT max(id) FROM admin_actions").fetchone()[0]


def test_가린_글만_모델에_보내고_답한_모델을_알려_준다(replies):
    sent = replies(
        **{"try": (200, guard("mask", "[전화번호_1] 알려줘"), {})},
        completions=(
            200,
            chat("답변", "length"),
            {"X-Prism-Routed-Alias": "prism-fast"},
        ),
    )
    before = last_action()
    response = ask()
    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["model"], body["answer"], body["is_cut"]) == (
        "prism-fast",
        "답변",
        True,
    )
    assert body["guard"]["result"] == "mask"
    assert len(sent) == 2
    question = sent[1][1]
    assert question["model"] == "prism-auto"
    assert question["messages"] == [{"role": "user", "content": "[전화번호_1] 알려줘"}]
    assert question["max_completion_tokens"] == 800
    # 질문에 개인정보가 있을 수 있어 작업 기록에 남기지 않는다
    assert last_action() == before


def test_막힌_질문은_모델에_보내지_않는다(replies):
    sent = replies(**{"try": (200, guard("block", ""), {})})
    body = ask().json()
    assert body["answer"] is None and body["model"] is None
    assert body["guard"]["message"] == "전송 차단"
    assert [url for url, _ in sent] == ["http://gateway/v1/guardrails/try"]


@pytest.mark.parametrize(
    ("status", "reply", "expected"),
    [
        (429, {"error": {"message": "예산 초과"}}, (429, "예산 초과")),
        (
            403,
            {"error": {"message": "정책에서 막은 모델"}},
            (502, "정책에서 막은 모델"),
        ),
        (200, {"choices": []}, (502, "답변을 읽지 못함. 다시 시도")),
    ],
)
def test_모델을_부르지_못하면_까닭을_보인다(replies, status, reply, expected):
    replies(
        **{"try": (200, guard("pass", "질문"), {})}, completions=(status, reply, {})
    )
    response = ask("prism-fast")
    assert (response.status_code, response.json()["detail"]) == expected
