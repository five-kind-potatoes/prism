"""켜져 있는 서버로 전체 흐름을 확인한다. 가짜 LLM만 써서 비용이 들지 않는다.

실행: python3 e2e/check.py
서버를 켤 때 PROVIDER_KEY_SECRET이 있어야 한다. 없으면 답변을 암호화할 수 없어 저장한 답변을 다시 쓰지 않는다.
"""

import json
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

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


def call_with_headers(key):
    """(상태 코드, Retry-After)를 돌려준다."""
    body = {"model": "prism-fake", "messages": [{"role": "user", "content": "안녕하세요"}]}
    request = urllib.request.Request(
        f"{GATEWAY}/v1/chat/completions", json.dumps(body).encode(), {"Authorization": f"Bearer {key}"}
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, None
    except urllib.error.HTTPError as error:
        return error.code, error.headers.get("Retry-After")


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


# 복귀 중인 모델은 일부러 낸 오류 한 번에도 다시 중단되어 점검 결과가 달라진다
not_ready = [
    m
    for m in json.loads(call(f"{GATEWAY}/health/models", "")[2])
    if m["model"] in ("fake/fake-model", "fake-claude/fake-claude-model") and m["state"] != "평소"
]
check("가짜 모델이 평소 상태", not not_ready, f"{not_ready} 복귀할 때까지 3분쯤 기다린 뒤 다시 실행하세요")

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
EMAIL = "hong@example.com"
API_KEY = "sk-proj-" + "Ab3dE6gH" * 8  # 지어낸 키


def check_personal_info(key, use):
    """LLM은 이름표만 받고, 서비스는 진짜 번호를 받는지 확인한다."""
    question = f"[조각] {PHONE}로 연락하고 {ACCOUNT}로 입금한 뒤 {EMAIL}로 알려 주세요"
    masked = "[조각] [전화번호_1]로 연락하고 [계좌번호_1]로 입금한 뒤 [이메일_1]로 알려 주세요"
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
            and ACCOUNT not in got
            and EMAIL not in got,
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
        and log["personal_info"] == {"전화번호": 1, "계좌번호": 1, "이메일": 1}
        and PHONE not in json.dumps(log)
        and EMAIL not in json.dumps(log),
        log,
    )

    before = received()
    blocked = [("900101-1234567", "주민등록번호"), ("4111 1111 1111 1111", "카드번호"), (API_KEY, "API 키")]
    for number, kind in blocked:
        status, request_id, body, _ = ask(key, f"{number} 확인", stream=kind == "API 키", **use)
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


print("\n[모델 등록]")
NEW = {"provider": "fake", "model": "e2e-registered-model"}
prices = {"input_price": 5, "cached_price": 5, "cache_write_price": 5, "output_price": 10}
switch_url = f"{CONSOLE}/models/{NEW['provider']}/{NEW['model']}"
set_alias("e2e-new-model", "fake", "fake-model")  # 앞선 점검에서 쓴 연결을 푼다
call(switch_url, ADMIN_TOKEN, {"is_enabled": False}, "PATCH")
status, _, body, _ = call(f"{CONSOLE}/models", ADMIN_TOKEN, NEW | prices)
check("모델 등록", status in (201, 409), body)  # 409는 앞선 점검에서 이미 등록한 것이다
status = call(f"{CONSOLE}/aliases/e2e-new-model", ADMIN_TOKEN, NEW, "PUT")[0]
check("꺼진 모델은 연결할 수 없음", status == 404, status)
call(switch_url, ADMIN_TOKEN, {"is_enabled": True}, "PATCH")
set_alias("e2e-new-model", **NEW)
status, request_id, body, _ = ask(key, "안녕하세요", model="e2e-new-model")
log = find_log(request_id)
check(
    "켠 모델이 답변하고 등록한 단가로 계산",
    log["provider_model"] == NEW["model"]
    and round(float(log["cost_usd"]) * 1_000_000) == log["input_tokens"] * 5 + log["output_tokens"] * 10,
    (body, log),
)


CHEAP = {"provider": "fake", "model": "e2e-cheap-model"}  # 예산 점검에서 저비용 모델로 쓴다
call(f"{CONSOLE}/models", ADMIN_TOKEN, CHEAP | dict.fromkeys(prices, 0.1))
call(f"{CONSOLE}/models/{CHEAP['provider']}/{CHEAP['model']}", ADMIN_TOKEN, {"is_enabled": True}, "PATCH")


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


print("\n[장애 대응]")
BROKEN = {"provider": "fake", "model": "fake-broken-model"}
CLAUDE = {"provider": "fake-claude", "model": "fake-claude-model"}


def model_state(model):
    states = json.loads(call(f"{GATEWAY}/health/models", "")[2])
    return next(m["state"] for m in states if m["model"] == model)


def set_fallbacks(alias, models):
    status, _, text, _ = call(f"{CONSOLE}/aliases/{alias}/fallbacks", ADMIN_TOKEN, {"models": models}, "PUT")
    assert status == 200, text


def set_limits(path, **body):
    status, _, text, _ = call(f"{CONSOLE}/teams/{path}/limits", ADMIN_TOKEN, body, "PATCH")
    assert status == 200, text


set_alias("e2e-failover", **BROKEN)
set_fallbacks("e2e-failover", [CLAUDE])
call(f"{FAKE_LLM}/break/{BROKEN['model']}", "", method="POST")
before = model_state("fake/fake-broken-model")
status, request_id, body, _ = ask(key, "안녕하세요", model="e2e-failover")
log = find_log(request_id)
check(
    "공급사가 고장 나도 대체 API가 답변",
    status == 200
    and json.loads(body)["model"] == log["provider_model"] == CLAUDE["model"]
    and (before != "평소" or log["attempts"] == 3),
    (before, body, log),
)
breaker = issue()
set_limits(f"{team['id']}/keys/{breaker['id']}", requests_per_minute=300)
for _ in range(80):  # 앞선 점검에서 복귀 중이었다면 요청의 10%만 고장 난 모델로 간다
    if model_state("fake/fake-broken-model") == "중단":
        break
    ask(breaker["key"], "안녕하세요", model="e2e-failover")
time.sleep(1.5)  # 두 서버는 상태를 1초마다 맞춘다
status, request_id, body, _ = ask(key, "안녕하세요", model="e2e-failover")
check(
    "계속 실패하면 중단하고 바로 대체 API로 보냄",
    model_state("fake/fake-broken-model") == "중단" and find_log(request_id)["attempts"] == 1,
    body,
)
call(f"{FAKE_LLM}/fix/{BROKEN['model']}", "", method="POST")
fixed_at = time.monotonic()  # 복귀는 30초쯤 걸리므로 다른 점검을 먼저 한다

set_alias("e2e-restart", "fake", "fake-model")
set_fallbacks("e2e-restart", [CLAUDE])
question = "[OpenAI끊김] 안녕하세요"
_, _, body, _ = ask(key, question, model="e2e-restart", stream=True, prism={"restart": True})
old, _, new = body.partition('"event":"restart"')
check(
    "도중에 끊기면 재시작 신호를 보내고 처음부터 답변",
    '"content"' in old and question in join_stream(new.partition("\n")[2])[0] and body.endswith("data: [DONE]\n\n"),
    body,
)
_, _, body, _ = ask(key, question, model="e2e-restart", stream=True)
check("신호를 지원하지 않으면 오류", "stream_interrupted" in body and "restart" not in body, body)


print("\n[예산과 한도]")


def new_team(**limits):
    created = json.loads(call(f"{CONSOLE}/teams", ADMIN_TOKEN, {"name": f"e2e-{time.time_ns()}"})[2])
    if limits:
        set_limits(created["id"], **limits)
    issued = call(f"{CONSOLE}/teams/{created['id']}/keys", ADMIN_TOKEN, {"name": "e2e"})[2]
    return created["id"], json.loads(issued)


def usage(team_id):
    return json.loads(call(f"{CONSOLE}/teams/{team_id}/usage", ADMIN_TOKEN)[2])


def code(body):
    return json.loads(body).get("error", {}).get("code")


# 길이를 정하지 않은 fake-model의 최대 비용은 $0.017쯤이라 $0.1이면 5건까지 예약된다
team_id, issued = new_team(monthly_budget_usd=0.1)
with ThreadPoolExecutor(10) as pool:
    answers = list(pool.map(lambda _: ask(issued["key"], "[지연] 안녕하세요"), range(10)))
statuses = sorted(a[0] for a in answers)
rejected = [a for a in answers if a[0] == 402]
check(
    "동시에 보내도 예산만큼만 통과",
    statuses == [200] * 5 + [402] * 5 and all(code(a[2]) == "budget_exceeded" for a in rejected),
    statuses,
)
check("거부한 요청도 기록", find_log(rejected[0][1])["provider"] is None)
check("쓰지 않은 금액은 돌아옴", ask(issued["key"], "안녕하세요")[0] == 200)
check("사용액이 예산보다 적음", 0 < float(usage(team_id)["used_usd"]) < 0.01, usage(team_id))
image = [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "https://example.com/a.png"}}]}]
status, _, body, _ = ask(issued["key"], image)
check("최대 비용을 모르는 요청 거부", (status, code(body)) == (400, "cost_not_predictable"), body)

set_alias("e2e-cheap", **CHEAP)
spent = float(usage(team_id)["used_usd"])
# 출력을 100토큰으로 묶으면 한 건의 최대 비용은 fake-model이 $0.0014, 저비용 모델이 $0.00014쯤이다
for name, left, want in [("80% 전에는 원래 모델", 1, "fake-model"), ("80%를 넘으면 저비용 모델로 전환", 0.0005, CHEAP["model"])]:
    set_limits(team_id, monthly_budget_usd=round(spent + left, 6), on_limit="downgrade", low_cost_alias="e2e-cheap")
    _, request_id, body, _ = ask(issued["key"], "안녕하세요", max_tokens=100)
    check(name, json.loads(body).get("model") == want, body)
    find_log(request_id)
set_limits(team_id, monthly_budget_usd=0.0001)
status, _, body, _ = ask(issued["key"], "안녕하세요", max_tokens=100)
check("저비용 모델도 100%에서 차단", (status, code(body)) == (402, "budget_exceeded"), body)
status, _, body, _ = ask(issued["key"], image)
check("저비용 전환 팀도 비용을 모르는 요청은 거부", (status, code(body)) == (400, "cost_not_predictable"), body)
set_limits(team_id, on_limit="notify")
_, _, body, _ = ask(issued["key"], "안녕하세요")
check("알림만 받는 팀은 그대로 답변", json.loads(body).get("model") == "fake-model", body)
alerts = json.loads(call(f"{CONSOLE}/budget-alerts", ADMIN_TOKEN)[2])
name = next(t["name"] for t in json.loads(call(f"{CONSOLE}/teams", ADMIN_TOKEN)[2]) if t["id"] == team_id)
check("80% 알림은 한 번만", len([a for a in alerts if a["team"] == name]) == 1, alerts)

team_id, issued = new_team()
set_limits(f"{team_id}/keys/{issued['id']}", requests_per_minute=5)
answers = [call_with_headers(issued["key"]) for _ in range(8)]
check(
    "분당 한도를 넘으면 거부하고 기다릴 시간을 알림",
    [a[0] for a in answers] == [200] * 5 + [429] * 3 and 0 < int(answers[-1][1]) <= 60,
    answers,
)

team_id, issued = new_team()
other = json.loads(call(f"{CONSOLE}/teams/{team_id}/keys", ADMIN_TOKEN, {"name": "e2e-other"})[2])
service = next(
    s
    for s in json.loads(call(f"{CONSOLE}/services", ADMIN_TOKEN)[2])
    if (s["team_id"], s["name"]) == (team_id, "e2e")
)


def set_service_limit(limit):
    url = f"{CONSOLE}/teams/{team_id}/services/{service['id']}/limit"
    status, _, text, _ = call(url, ADMIN_TOKEN, {"monthly_limit_usd": limit}, "PUT")
    assert status == 200, text


check("한도가 없는 서비스는 팀 예산만 확인", ask(issued["key"], "안녕하세요")[0] == 200)
set_service_limit(0)
status, request_id, body, _ = ask(issued["key"], "안녕하세요")
check(
    "서비스 한도를 넘으면 거부하고 기록",
    (status, code(body)) == (402, "service_limit_exceeded")
    and find_log(request_id)["error_code"] == "service_limit_exceeded",
    body,
)
status, _, body, _ = call(f"{GATEWAY}/v1/responses", issued["key"], {"model": "prism-fake", "input": "안녕하세요"})
check("개발 도구의 요청도 서비스 한도로 거부", (status, code(body)) == (402, "service_limit_exceeded"), body)
check("같은 팀의 다른 서비스는 계속 답변", ask(other["key"], "안녕하세요")[0] == 200)
rotated = json.loads(call(f"{CONSOLE}/teams/{team_id}/keys/{issued['id']}/rotate", ADMIN_TOKEN, {"overlap_hours": 1})[2])
check("키를 교체해도 서비스 한도가 이어짐", ask(rotated["key"], "안녕하세요")[0] == 402)
set_service_limit(None)
check("한도를 없애면 다시 답변", ask(rotated["key"], "안녕하세요")[0] == 200)

# 질문한 직원의 팀이 비용을 내는 서비스
def put(path, body):
    status, _, text, _ = call(f"{CONSOLE}{path}", ADMIN_TOKEN, body, "PUT")
    assert status == 200, text
    return json.loads(text)


def hire(team):
    number = f"e2e-{time.time_ns()}"
    body = {"employee_no": number, "name": "시험 직원", "team_id": team}
    return json.loads(call(f"{CONSOLE}/accounts", ADMIN_TOKEN, body)[2]) | {"no": number}


owner_id, issued = new_team()
team_id, _ = new_team()
service = next(s for s in json.loads(call(f"{CONSOLE}/services", ADMIN_TOKEN)[2]) if s["team_id"] == owner_id)
put(f"/services/{service['id']}/billing", {"billed_to": "user_team"})
first, second = hire(team_id), hire(team_id)
status, request_id, body, _ = ask(issued["key"], "안녕하세요", prism={"user": first["no"]})
log = find_log(request_id)
check(
    "비용은 질문한 직원의 팀이 냄",
    status == 200 and float(usage(team_id)["used_usd"]) == float(log["budget_usd"]) > 0 == float(usage(owner_id)["used_usd"]),
    body,
)
status, _, body, _ = ask(issued["key"], "안녕하세요", prism={})
check("사번이 없으면 거부", (status, code(body)) == (400, "employee_required"), body)
status, _, body, _ = ask(issued["key"], "안녕하세요", prism={"user": "e2e-nobody"})
check("명단에 없는 직원은 거부", (status, code(body)) == (403, "employee_not_found"), body)

put(f"/teams/{team_id}/employees/{first['id']}/limit", {"monthly_limit_usd": 0})
status, _, body, _ = ask(issued["key"], "안녕하세요", prism={"user": first["no"]})
check("한도를 넘은 직원만 거부", (status, code(body)) == (402, "employee_limit_exceeded"), body)
check("같은 팀의 다른 직원은 계속 답변", ask(issued["key"], "안녕하세요", prism={"user": second["no"]})[0] == 200)
own = {"name": "시험 노트북", "account_id": first["id"]}
own = json.loads(call(f"{CONSOLE}/teams/{team_id}/keys", ADMIN_TOKEN, own)[2])["key"]
status, _, body, _ = call(f"{GATEWAY}/v1/responses", own, {"model": "prism-fake", "input": "안녕하세요"})
check("직원용 키도 같은 한도로 거부", (status, code(body)) == (402, "employee_limit_exceeded"), body)
put(f"/teams/{team_id}/employees/{first['id']}/limit", {"monthly_limit_usd": None})
status, request_id, body, _ = ask(own, "안녕하세요", prism={"user": second["no"]})
check("직원용 키는 적힌 사번 대신 주인으로 기록", status == 200 and find_log(request_id)["user_id"] == first["no"], body)
call(f"{CONSOLE}/accounts/{first['id']}", ADMIN_TOKEN, {"is_active": False}, "PATCH")
status, _, body, _ = ask(own, "안녕하세요")
check("사용이 중지된 직원의 키는 거부", (status, code(body)) == (403, "employee_inactive"), body)

team_id, issued = new_team()
for user in ({"user": "emp-001"}, {"user": "emp-001"}, {"user": "emp-002"}, {}):
    _, request_id, _, _ = ask(issued["key"], "안녕하세요", prism=user)
    find_log(request_id)
users = json.loads(call(f"{CONSOLE}/teams/{team_id}/usage/users", ADMIN_TOKEN)[2])
check(
    "직원별 사용량을 더하면 팀 사용량과 같음",
    {u["user_id"]: u["requests"] for u in users} == {"emp-001": 2, "emp-002": 1, None: 1}
    and round(sum(float(u["used_usd"]) for u in users), 8) == float(usage(team_id)["used_usd"]) > 0,
    users,
)

# 조직도: 팀 예산이 남아도 위 조직의 예산이 끝나면 막고, 위 조직에서 빼면 다시 답한다
division, _ = new_team()
put(f"/teams/{team_id}/parent", {"parent_id": division})
put(f"/teams/{division}/org-budget", {"org_budget_usd": 0})
status, request_id, body, _ = ask(issued["key"], "안녕하세요")
check(
    "위 조직의 예산이 끝나면 아래 팀도 거부",
    (status, code(body)) == (402, "org_budget_exceeded")
    and find_log(request_id)["error_code"] == "org_budget_exceeded",
    body,
)
put(f"/teams/{team_id}/parent", {"parent_id": None})
check("위 조직에서 빼면 다시 답변", ask(issued["key"], "안녕하세요")[0] == 200)

# 비용 줄이기: 저장한 답변을 다시 쓰고, 긴 대화를 줄이고, Claude가 지시문을 기억하게 한다
team_id, issued = new_team()
service = next(s for s in json.loads(call(f"{CONSOLE}/services", ADMIN_TOKEN)[2]) if s["team_id"] == team_id)
saving = f"/services/{service['id']}"


def reused(question, **extra):
    """(저장한 답변을 썼는지, 답변, 요청 기록)"""
    status, request_id, body, _ = ask(issued["key"], question, **extra)
    assert status == 200, body
    log = find_log(request_id)
    return log["answer_reuse"], body, log


how = f"연차 신청 방법 알려줘 {time.time_ns()}"
reused(how)
check("설정하지 않은 서비스는 매번 새로 답변", reused(how)[0] is None)
put(f"{saving}/saving", {"answer_reuse": "similar", "answer_reuse_minutes": 10, "keep_turns": 5})
_, first, made = reused(how)
kind, again, log = reused(how)
check(
    "같은 질문은 저장한 답변으로 비용 없이 답변",
    kind == "same"
    and json.loads(again)["choices"][0]["message"]["content"] == json.loads(first)["choices"][0]["message"]["content"]
    and (float(log["cost_usd"]), log["attempts"]) == (0, 0)
    and float(log["saved_usd"]) == float(made["cost_usd"]) > 0,
    log,
)
kind, body, _ = reused(how, stream=True)
check("스트리밍으로 물어도 같은 답변", (kind, join_stream(body)[0]) == ("same", json.loads(first)["choices"][0]["message"]["content"]), body)
check("다시 생성하면 새로 답변", reused(how, prism={"task": "전체 점검", "prompt_version": "v1", "fresh": True})[0] is None)
ask(issued["key"], "출장 정산은 어떻게 해요?")
check("말투만 다른 질문도 같은 답변", reused("출장 정산 방법 좀 알려 주세요")[0] == "similar")
check("뜻이 다른 질문은 새로 답변", reused("출장 취소 방법 좀 알려 주세요")[0] is None)
reused("010-1234-5678로 전화해도 돼?")
check("개인정보가 있던 질문은 저장하지 않음", reused("010-1234-5678로 전화해도 돼?")[0] is None)
status, _, text, _ = call(f"{CONSOLE}{saving}/saved-answers/clear", ADMIN_TOKEN, {}, "POST")
check("저장한 답변을 비우면 새로 답변", status == 200 and reused(how)[0] is None, text)

long = []
for i in range(11):
    long += [{"role": "user", "content": f"질문{i}"}, {"role": "assistant", "content": f"답{i}"}]
long = [{"role": "system", "content": "회사 규정 " * 300}, *long, {"role": "user", "content": f"마지막 {time.time_ns()}"}]
_, _, log = reused(long)
check("긴 대화는 오래된 질문을 빼고 전송", log["trimmed_turns"] == 5, log)
set_alias("e2e-cached", "fake-claude", "fake-claude-model")
reused(long, model="e2e-cached")
check("이어지는 대화는 Claude가 기억하게 표시", '"cache_control"' in json.dumps(json.loads(call(f"{FAKE_LLM}/received", "")[2])), "cache_control 없음")

# 두 서버가 상태를 읽는 때가 1초쯤 다르므로, 한 번 읽은 값으로 판단한다
while (state := model_state("fake/fake-broken-model")) == "중단" and time.monotonic() - fixed_at < 50:
    time.sleep(1)
check("고치면 조금씩 되돌림", state == "복귀 중 10%", state)

print("\n모두 정상입니다")
