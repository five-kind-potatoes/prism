"""작은 LLM(router-llm)에게 "작은 AI에게 맡겨도 되는 요청인가"를 묻는다.

ROUTER_LLM_URL이 비어 있으면 묻지 않고, 늦거나 실패하면 라우터는 글 특징만으로 판단한다.
"""

import json
import logging
import math
import os
import time
import urllib.request

from router.learned import MAX_CHARS

logger = logging.getLogger(__name__)

# learned.json의 llm 가중치는 이 문장으로 얻은 답으로 학습했다. 바꾸면 다시 학습해야 한다
PROMPT = (
    "다음 요청은 작은 AI에게 맡겨도 되는 쉬운 요청인가, 아니면 정확한 지식이나 깊은 추론이 필요한 어려운 요청인가? "
    "작은 AI에게 맡겨도 되면 '예', 아니면 '아니오'로만 답하라.\n\n[요청]\n{q}"
)

# GPU 서버가 꺼져 있으면 요청마다 시간 제한까지 기다리게 된다. 연달아 실패하면 잠시 묻지 않는다
MAX_FAILURES = 3
PAUSE_SECONDS = 30.0


class LLMJudge:
    def __init__(self, url: str, model: str = "router-llm", timeout: float = 0.12):
        self.url = url.rstrip("/") + "/v1/chat/completions"
        self.model = model
        self.timeout = timeout
        self.failures = 0
        self.paused_until = 0.0

    def ask(self, text: str) -> float | None:
        """'예'일 확률(0~1). 답을 얻지 못하면 None."""
        if time.monotonic() < self.paused_until:
            return None
        body = {
            "model": self.model,
            "messages": [{"role": "user", "content": PROMPT.format(q=text.strip()[:MAX_CHARS])}],
            "max_tokens": 1,
            "temperature": 0,
            "logprobs": True,
            "top_logprobs": 20,
            "chat_template_kwargs": {"enable_thinking": False},
        }
        request = urllib.request.Request(
            self.url, json.dumps(body).encode(), {"Content-Type": "application/json"}
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                answer = json.load(response)
            value = probability_of_yes(answer["choices"][0]["logprobs"]["content"][0]["top_logprobs"])
        except (OSError, ValueError, KeyError, IndexError, TypeError) as error:
            self.failures += 1
            if self.failures >= MAX_FAILURES:
                self.paused_until = time.monotonic() + PAUSE_SECONDS
            # 질문 내용은 남기지 않는다
            logger.warning("router-llm 호출 실패, 글 특징만으로 판단합니다: %s", type(error).__name__)
            return None
        self.failures = 0
        return value


def probability_of_yes(top: list[dict]) -> float | None:
    """첫 글자 후보에서 '예'와 '아니오'(첫 토큰 '아')만 비교한다. 둘 다 없으면 None."""
    found = {item["token"].strip(): math.exp(item["logprob"]) for item in top}
    yes, no = found.get("예", 0.0), found.get("아", 0.0)
    return yes / (yes + no) if yes + no > 0 else None


def load_judge_from_env() -> LLMJudge | None:
    url = os.environ.get("ROUTER_LLM_URL", "").strip()
    if not url:
        return None
    return LLMJudge(
        url,
        os.environ.get("ROUTER_LLM_MODEL", "").strip() or "router-llm",
        float(os.environ.get("ROUTER_LLM_TIMEOUT_MS", "").strip() or 120) / 1000,
    )
