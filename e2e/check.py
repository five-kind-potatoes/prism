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


def call(url, token, body=None):
    """(상태 코드, 요청 ID, 본문, 본문 조각이 도착한 시각들)을 돌려준다."""
    data = json.dumps(body).encode() if body else None
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    try:
        response = urllib.request.urlopen(urllib.request.Request(url, data, headers), timeout=30)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        lines, times = [], []
        for line in response:
            lines.append(line.decode())
            times.append(time.monotonic())
        return response.status, response.headers.get("X-Request-ID"), "".join(lines), times


def ask(key, question, stream=False, model="prism-fake"):
    return call(
        f"{GATEWAY}/v1/chat/completions",
        key,
        {
            "model": model,
            "stream": stream,
            "messages": [{"role": "user", "content": question}],
            "prism": {"task": "전체 점검", "prompt_version": "v1"},
        },
    )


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

status, request_id, body, _ = ask(key, "연차는 며칠인가요?")
check("일반 답변", status == 200 and "연차는 며칠인가요?" in body, body)
log = find_log(request_id)
check(
    "토큰과 비용 기록",
    log["team"] == "e2e-team"
    and log["task_name"] == "전체 점검"
    and log["input_tokens"] > 0
    and float(log["cost_usd"]) > 0,
    log,
)

status, request_id, body, times = ask(key, "스트리밍으로 답해 주세요", stream=True)
check("스트리밍 답변", status == 200 and body.endswith("data: [DONE]\n\n"), body)
check("답변이 나눠서 도착", times[-1] - times[0] > 0.3, times[-1] - times[0])
log = find_log(request_id)
check(
    "스트리밍 기록",
    log["is_streaming"] and log["output_tokens"] > 0 and log["first_token_ms"] < log["latency_ms"],
    log,
)

for question, want_status, want_code in [
    ("[오류]", 502, "provider_error"),
    ("[한도초과]", 429, "provider_rate_limited"),
]:
    status, request_id, body, _ = ask(key, question)
    log = find_log(request_id)
    check(f"LLM {question} 처리", (status, log["error_code"]) == (want_status, want_code), body)

status, request_id, body, _ = ask(key, "[끊김] 스트리밍", stream=True)
check("LLM [끊김] 처리", "stream_interrupted" in body and "[DONE]" not in body, body)
check("끊긴 답변 기록", find_log(request_id)["error_code"] == "stream_interrupted")

print("\n모두 정상입니다")
