"""별칭 하나로 일반 답변, 스트리밍, 도구 호출, 번호 복원, 비용 기록을 확인한다.

실제 LLM에 연결된 별칭이면 아주 적은 비용이 든다. CI에서는 실행하지 않는다.
먼저 db/dev-seed.sql의 테스트용 키를 넣어야 한다.

실행: python3 e2e/check_real.py prism-fast
"""

import json
import sys
import time
import urllib.error
import urllib.request

KEY = "prism-local-only-key"
TOOL = {
    "type": "function",
    "function": {
        "name": "get_leave",
        "description": "직원의 남은 연차 일수를 조회한다",
        "parameters": {
            "type": "object",
            "properties": {"employee": {"type": "string", "description": "직원 이름"}},
            "required": ["employee"],
        },
    },
}


def call(url, token, body=None):
    data = json.dumps(body).encode() if body else None
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data, headers), timeout=120) as r:
            return r.read().decode(), r.headers
    except urllib.error.HTTPError as error:
        raise SystemExit(f"실패 {error.code}: {error.read().decode()}") from None


def ask(messages, **extra):
    body = {"model": alias, "messages": messages, "prism": {"task": "실제 LLM 점검"}} | extra
    text, headers = call("http://localhost:8002/v1/chat/completions", KEY, body)
    ids.append(headers["X-Request-ID"])
    return text


def check(name, ok, detail):
    print("성공" if ok else "실패", name, "→", detail)
    if not ok:
        raise SystemExit(1)


if len(sys.argv) != 2:
    raise SystemExit("별칭을 적어 주세요. 예: python3 e2e/check_real.py prism-fast")
alias, ids = sys.argv[1], []
hello = [{"role": "user", "content": "한국어로 한 문장만 인사해 주세요."}]

answer = json.loads(ask(hello))["choices"][0]
check("일반 답변", bool(answer["message"]["content"]), answer["message"]["content"])

body = ask(hello, stream=True)
chunks = [json.loads(line[6:]) for line in body.splitlines() if line.startswith("data: {")]
text = "".join(c["delta"].get("content") or "" for chunk in chunks for c in chunk["choices"])
check("스트리밍 답변", bool(text) and body.endswith("data: [DONE]\n\n"), text)

question = {"role": "user", "content": "[도구] get_leave로 직원 kim의 남은 연차를 조회해서 알려 주세요."}
message = json.loads(ask([question], tools=[TOOL]))["choices"][0]["message"]
calls = message.get("tool_calls") or []
check("도구 호출", bool(calls), [c["function"] for c in calls])
results = [{"role": "tool", "tool_call_id": c["id"], "content": "7일"} for c in calls]
answer = json.loads(ask([question, message, *results], tools=[TOOL]))["choices"][0]
check("도구 결과를 받은 답변", "7" in (answer["message"]["content"] or ""), answer["message"]["content"])

# 실제 모델이 이름표를 바꾸지 않고 그대로 써야 번호가 복원된다. 번호는 지어낸 것이다
phone = "010-1234-5678"
note = [{"role": "user", "content": f"문의 전화 {phone}를 넣어 고객 안내 문자를 한 문장으로 써 주세요."}]
text = json.loads(ask(note))["choices"][0]["message"]["content"]
check("번호 복원", phone in text, text)
body = ask(note, stream=True)
chunks = [json.loads(line[6:]) for line in body.splitlines() if line.startswith("data: {")]
text = "".join(c["delta"].get("content") or "" for chunk in chunks for c in chunk["choices"])
check("번호 복원 (스트리밍)", phone in text, text)
question = {"role": "user", "content": f"[도구] send_text로 {phone}에 '안녕하세요'를 보내 주세요."}
tool = {"type": "function", "function": {
    "name": "send_text",
    "description": "문자를 보낸다",
    "parameters": {
        "type": "object",
        "properties": {"number": {"type": "string"}, "text": {"type": "string"}},
        "required": ["number", "text"],
    },
}}
message = json.loads(ask([question], tools=[tool]))["choices"][0]["message"]
calls = [c["function"] for c in message.get("tool_calls") or []]
check("도구 인자의 번호 복원", bool(calls) and json.loads(calls[0]["arguments"])["number"] == phone, calls)

time.sleep(1)  # 기록은 답변을 보낸 직후에 저장된다
logs = [json.loads(call(f"http://localhost:8001/requests/{i}", "local-admin-token")[0]) for i in ids]
check(
    "비용 기록",
    all(log["cost_usd"] and float(log["cost_usd"]) > 0 for log in logs),
    f"{logs[0]['provider']} {logs[0]['provider_model']}, 요청 {len(logs)}번에 "
    f"{sum(float(log['cost_usd']) for log in logs):.8f}달러",
)
print("\n모두 정상입니다")
