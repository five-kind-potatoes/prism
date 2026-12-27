"""켜져 있는 서버로 전체 흐름을 확인한다. 가짜 LLM만 써서 비용이 들지 않는다.

실행: python3 e2e/check.py
"""

import json
import time
import urllib.error
import urllib.request

CONSOLE = "http://localhost:8001"
GATEWAY = "http://localhost:8002"
ADMIN_TOKEN = "local-admin-token"


def call(url, token, body=None, method=None):
    """(상태 코드, 요청 ID, 본문, 본문 조각이 도착한 시각들)을 돌려준다."""
    data = json.dumps(body).encode() if body else None
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    try:
        response = urllib.request.urlopen(urllib.request.Request(url, data, headers, method=method), timeout=30)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        lines, times = [], []
        for line in response:
            lines.append(line.decode())
            times.append(time.monotonic())
        return response.status, response.headers.get("X-Request-ID"), "".join(lines), times


def ask(key, question, model="prism-fake", **extra):
    """question은 질문 하나 또는 대화 전체다."""
    messages = question
    if isinstance(question, str):
        messages = [{"role": "user", "content": question}]
    body = {"model": model, "messages": messages}
    body |= {"prism": {"task": "전체 점검", "prompt_version": "v1"}} | extra
    return call(f"{GATEWAY}/v1/chat/completions", key, body)


def set_alias(alias, provider, model):
    body = {"provider": provider, "model": model}
    status, _, text, _ = call(f"{CONSOLE}/aliases/{alias}", ADMIN_TOKEN, body, "PUT")
    assert status == 200, text


def join_stream(body):
    """답변 조각을 모아 (글, 도구 호출 목록, 끝난 이유)로 만든다."""
    text, calls, finish = "", [], None
    for line in body.splitlines():
        if not line.startswith("data: {"):
            continue
        for choice in json.loads(line[6:])["choices"]:
            finish = choice["finish_reason"] or finish
            text += choice["delta"].get("content") or ""
            for part in choice["delta"].get("tool_calls", []):
                if part["index"] == len(calls):
                    calls.append({"id": part["id"], "type": "function"})
                    calls[-1]["function"] = {"name": part["function"]["name"], "arguments": ""}
                calls[part["index"]]["function"]["arguments"] += part["function"]["arguments"]
    return text, calls, finish


def find_log(request_id):
    # 기록은 답변을 보낸 직후에 저장되므로 잠깐 기다릴 수 있다
    for _ in range(20):
        status, _, body, _ = call(f"{CONSOLE}/requests/{request_id}", ADMIN_TOKEN)
        if status == 200:
            return json.loads(body)
        time.sleep(0.1)
    raise AssertionError(f"요청 기록이 없습니다: {request_id}")


def check(name, ok, detail=""):
    print(("성공" if ok else "실패"), name, "" if ok else f"→ {detail}")
    if not ok:
        raise SystemExit(1)


teams = json.loads(call(f"{CONSOLE}/teams", ADMIN_TOKEN)[2])
team = next((t for t in teams if t["name"] == "e2e-team"), None)
if team is None:
    team = json.loads(call(f"{CONSOLE}/teams", ADMIN_TOKEN, {"name": "e2e-team"})[2])
status, _, body, _ = call(
    f"{CONSOLE}/teams/{team['id']}/keys", ADMIN_TOKEN, {"name": f"run-{time.time_ns()}"}
)
check("키 발급", status == 201, body)
key = json.loads(body)["key"]

status, _, body, _ = ask("wrong-key", "안녕하세요")
check("틀린 키 거부", status == 401, body)

status, _, body, _ = ask(key, "안녕하세요", model="no-such-alias")
check("없는 별칭 거부", status == 404 and "model_not_found" in body, body)

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": name,
            "parameters": {"type": "object", "properties": {"employee": {"type": "string"}}},
        },
    }
    for name in ("get_leave", "get_team")
]


def check_provider(key, provider, model):
    """별칭 e2e-swap을 이 모델로 옮기고, 똑같은 요청을 보내 똑같은 결과를 기대한다."""
    print(f"\n[{provider}] 별칭 e2e-swap → {model}")
    set_alias("e2e-swap", provider, model)
    use = {"model": "e2e-swap"}

    status, request_id, body, _ = ask(key, "연차는 며칠인가요?", temperature=0.5, **use)
    answer = json.loads(body)
    check(
        "일반 답변",
        status == 200
        and "연차는 며칠인가요?" in answer["choices"][0]["message"]["content"]
        and answer["choices"][0]["finish_reason"] == "stop",
        body,
    )
    log = find_log(request_id)
    check(
        "모델, 토큰, 비용 기록",
        log["team"] == "e2e-team"
        and log["task_name"] == "전체 점검"
        and (log["provider"], log["provider_model"]) == (provider, model)
        and log["input_tokens"] == answer["usage"]["prompt_tokens"] > 0
        and float(log["cost_usd"]) > 0,
        log,
    )
    cost = float(log["cost_usd"])

    status, request_id, body, times = ask(key, "스트리밍으로 답해 주세요", stream=True, **use)
    text, _, finish = join_stream(body)
    check(
        "스트리밍 답변",
        status == 200
        and "스트리밍으로 답해 주세요" in text
        and finish == "stop"
        and body.endswith("data: [DONE]\n\n"),
        body,
    )
    check("답변이 나눠서 도착", times[-1] - times[0] > 0.3, times[-1] - times[0])
    log = find_log(request_id)
    check(
        "스트리밍 기록",
        log["is_streaming"]
        and log["output_tokens"] > 0
        and log["first_token_ms"] < log["latency_ms"],
        log,
    )

    for stream in (False, True):
        question = {"role": "user", "content": "[도구] 연차와 팀을 알려 주세요"}
        _, _, body, _ = ask(key, [question], tools=TOOLS, stream=stream, **use)
        if stream:
            _, calls, finish = join_stream(body)
        else:
            choice = json.loads(body)["choices"][0]
            calls, finish = choice["message"]["tool_calls"], choice["finish_reason"]
        check(
            f"도구 호출{' (스트리밍)' if stream else ''}",
            finish == "tool_calls"
            and [c["function"]["name"] for c in calls] == ["get_leave", "get_team"]
            and all(json.loads(c["function"]["arguments"]) == {"employee": "kim"} for c in calls),
            body,
        )
        results = [
            {"role": "tool", "tool_call_id": c["id"], "content": f"결과{i}"}
            for i, c in enumerate(calls)
        ]
        history = [question, {"role": "assistant", "content": None, "tool_calls": calls}, *results]
        _, _, body, _ = ask(key, history, tools=TOOLS, **use)
        check("도구 결과 전달", "결과0, 결과1" in body, body)

    for question, want_status, want_code in [
        ("[오류]", 502, "provider_error"),
        ("[한도초과]", 429, "provider_rate_limited"),
    ]:
        status, request_id, body, _ = ask(key, question, **use)
        code = json.loads(body)["error"]["code"]
        log = find_log(request_id)
        check(
            f"LLM {question} 처리",
            (status, code, log["error_code"]) == (want_status, want_code, want_code),
            body,
        )

    status, request_id, body, _ = ask(key, "[끊김] 스트리밍", stream=True, **use)
    check("LLM [끊김] 처리", "stream_interrupted" in body and "[DONE]" not in body, body)
    check("끊긴 답변 기록", find_log(request_id)["error_code"] == "stream_interrupted")
    return cost


openai_cost = check_provider(key, "fake", "fake-model")
claude_cost = check_provider(key, "fake-claude", "fake-claude-model")
check("별칭을 옮기면 요금도 바뀜", claude_cost > openai_cost, (openai_cost, claude_cost))

print("\n모두 정상입니다")
