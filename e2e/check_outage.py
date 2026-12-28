"""Prism 서버 한 대와 Redis를 차례로 끄고 켜면서 답변이 계속 나오는지 확인한다. 비용은 들지 않는다.

노트북과 CI에서만 쓴다. 끝나면 껐던 것을 다시 켠다.
실행: python3 e2e/check_outage.py
"""

import json
import subprocess
import threading
import time
import urllib.error
import urllib.request
from collections import Counter

CONSOLE = "http://localhost:8001"
GATEWAY = "http://localhost:8002"
ADMIN_TOKEN = "local-admin-token"


def call(url, token, body=None):
    data = json.dumps(body).encode() if body else None
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data, headers), timeout=30) as response:
            return response.status, response.read().decode()
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode()


def ask(question="안녕하세요"):
    body = {"model": "prism-fake", "messages": [{"role": "user", "content": question}], "max_tokens": 100}
    return call(f"{GATEWAY}/v1/chat/completions", key, body)


def used():
    return float(json.loads(call(f"{CONSOLE}/teams/{team['id']}/usage", ADMIN_TOKEN)[1])["used_usd"])


def compose(*args):
    subprocess.run(["docker", "compose", *args], check=True, capture_output=True)


def check(name, ok, detail=""):
    print(("성공" if ok else "실패"), name, "" if ok else f"→ {detail}")
    if not ok:
        raise SystemExit(1)


team = json.loads(call(f"{CONSOLE}/teams", ADMIN_TOKEN, {"name": f"e2e-outage-{time.time_ns()}"})[1])
key = json.loads(call(f"{CONSOLE}/teams/{team['id']}/keys", ADMIN_TOKEN, {"name": "e2e"})[1])["key"]
servers = subprocess.run(
    ["docker", "compose", "ps", "-q", "gateway-api"], check=True, capture_output=True, text=True
).stdout.split()
check("서버 두 대가 켜져 있음", len(servers) == 2, servers)

try:
    results = []
    stop = threading.Event()

    def keep_asking():
        while not stop.is_set():
            results.append(ask())
            time.sleep(0.1)

    asking = threading.Thread(target=keep_asking)
    asking.start()
    time.sleep(1)
    subprocess.run(["docker", "kill", servers[0]], check=True, capture_output=True)
    killed_at = len(results)
    time.sleep(5)
    stop.set()
    asking.join()
    after = Counter(status for status, _ in results[killed_at + 1 :])  # 끄는 순간 보내던 요청은 끊길 수 있다
    check("서버 한 대를 꺼도 새 요청에 답변", set(after) == {200} and after[200] > 10, after)
finally:
    compose("up", "-d", "--no-recreate")

time.sleep(5)  # 입구는 다시 켜진 서버를 2초 안에 알게 된다
before = used()
try:
    compose("stop", "redis")
    start = time.monotonic()
    first = [ask() for _ in range(3)]
    check("Redis가 꺼져도 답변", all(s == 200 for s, _ in first), first)
    check("답변이 늦어지지 않음", time.monotonic() - start < 5, time.monotonic() - start)
    more = Counter(ask()[0] for _ in range(42))
    check("서버마다 분당 20건까지만 허용", more == {200: 37, 429: 5}, more)
finally:
    compose("start", "redis")

for _ in range(20):
    if (last := ask())[0] == 200:
        break
    time.sleep(0.5)
check("Redis를 켜면 원래 한도로 돌아감", last[0] == 200, last)
check("꺼져 있던 동안의 비용도 기록", used() > before, (before, used()))
time.sleep(1.5)
month = subprocess.run(
    ["docker", "compose", "exec", "-T", "redis", "redis-cli", "--scan", "--pattern", f"prism:{{team:{team['id']}}}:budget:*"],
    check=True, capture_output=True, text=True,
).stdout.strip()
spent = subprocess.run(
    ["docker", "compose", "exec", "-T", "redis", "redis-cli", "HGET", month, "spent"],
    check=True, capture_output=True, text=True,
).stdout.strip()
check("Redis의 사용액이 DB 기록과 같음", round(used() * 100_000_000) == int(spent), (used(), spent))

print("\n모두 정상입니다")
