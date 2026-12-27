"""켜져 있는 서버로 전체 흐름을 확인한다. 가짜 LLM만 써서 비용이 들지 않는다.

실행: python3 e2e/check.py
"""

import json
import time
import urllib.error
import urllib.request

CONSOLE = "http://localhost:8001"
GATEWAY = "http://localhost:8002"
FAKE_LLM = "http://localhost:8003"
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


def received():
    """가짜 LLM이 최근에 받은 요청. 새 것부터 최대 20개다."""
    return call(f"{FAKE_LLM}/received", "")[2]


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
    check_personal_info(key, use)
    return cost


PHONE, ACCOUNT = "010-1234-5678", "110-123-456789"  # 지어낸 번호


def check_personal_info(key, use):
    """LLM은 이름표만 받고, 서비스는 진짜 번호를 받는지 확인한다."""
    question = f"[조각] {PHONE}로 연락하고 {ACCOUNT}로 입금해 주세요"
    masked = "[조각] [전화번호_1]로 연락하고 [계좌번호_1]로 입금해 주세요"
    for stream in (False, True):
        status, request_id, body, _ = ask(
            key, question, stream=stream, prism={"task": "전체 점검", "user": "emp-001"}, **use
        )
        text = join_stream(body)[0] if stream else json.loads(body)["choices"][0]["message"]["content"]
        got = received()
        check(
            f"번호 마스킹과 복원{' (스트리밍)' if stream else ''}",
            status == 200
            and text.endswith(question)
            and masked in json.dumps(json.loads(got)[0], ensure_ascii=False)
            and PHONE not in got
            and ACCOUNT not in got,
            f"{body}\nLLM이 받은 요청: {got}",
        )
        _, _, body, _ = ask(key, f"[도구] {PHONE}로 보내 주세요", tools=TOOLS, stream=stream, **use)
        calls = join_stream(body)[1] if stream else json.loads(body)["choices"][0]["message"]["tool_calls"]
        check(
            f"도구 인자 복원{' (스트리밍)' if stream else ''}",
            len(calls) == 2
            and all(json.loads(c["function"]["arguments"])["number"] == PHONE for c in calls),
            body,
        )
    log = find_log(request_id)
    check(
        "감사 로그에 사용자와 번호 개수만 기록",
        log["user_id"] == "emp-001"
        and log["personal_info"] == {"전화번호": 1, "계좌번호": 1}
        and PHONE not in json.dumps(log),
        log,
    )

    before = received()
    for number, kind in [("900101-1234567", "주민등록번호"), ("4111 1111 1111 1111", "카드번호")]:
        status, request_id, body, _ = ask(key, f"{number} 고객", **use)
        log = find_log(request_id)
        check(
            f"{kind} 차단",
            status == 400
            and json.loads(body)["error"]["code"] == log["error_code"] == "personal_info_blocked"
            and kind in body
            and number not in body
            and log["personal_info"] == {kind: 1}
            and log["provider"] is None,
            (body, log),
        )
    check("차단한 요청은 LLM에 보내지 않음", received() == before)


openai_cost = check_provider(key, "fake", "fake-model")
claude_cost = check_provider(key, "fake-claude", "fake-claude-model")
check("별칭을 옮기면 요금도 바뀜", claude_cost > openai_cost, (openai_cost, claude_cost))


print("\n[Prism 키]")
keys_url = f"{CONSOLE}/teams/{team['id']}/keys"


def issue(**extra):
    body = {"name": f"run-{time.time_ns()}"} | extra
    return json.loads(call(keys_url, ADMIN_TOKEN, body)[2])


def works(key):
    return call(f"{GATEWAY}/v1/key", key)[0] == 200


old = issue()
status, _, body, _ = call(f"{keys_url}/{old['id']}/rotate", ADMIN_TOKEN, {"overlap_hours": 1})
new = json.loads(body)
check("교체하면 두 키가 함께 동작", status == 201 and works(old["key"]) and works(new["key"]), body)
call(f"{keys_url}/{old['id']}/revoke", ADMIN_TOKEN, method="POST")
check("폐기한 키만 바로 거부", not works(old["key"]) and works(new["key"]))
now = issue()
call(f"{keys_url}/{now['id']}/rotate", ADMIN_TOKEN, {"overlap_hours": 0})
check("만료된 키 거부", "만료된" in call(f"{GATEWAY}/v1/key", now["key"])[2])

limited = issue(allowed_aliases=["prism-fake"])["key"]
status, request_id, body, _ = ask(limited, "안녕하세요", model="e2e-swap")
check(
    "허용하지 않은 모델 거부와 기록",
    status == 403 and find_log(request_id)["error_code"] == "model_not_allowed",
    body,
)
check("허용한 모델 사용", ask(limited, "안녕하세요")[0] == 200)

print("\n모두 정상입니다")
