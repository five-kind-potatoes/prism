import os

import httpx2
from fastapi import HTTPException

# 콘솔이 게이트웨이를 부를 때 쓰는 주소와 Prism 키. AI를 부른 비용은 이 키의 팀 예산에서 뺀다
GATEWAY_URL = os.environ.get("GATEWAY_URL", "").rstrip("/")
PRISM_KEY = os.environ.get("CONSOLE_PRISM_KEY", "")
# 검사 항목의 이름이 회사 밖으로 나가지 않게 사내 LLM을 쓴다
AI_ALIAS = os.environ.get("CONSOLE_AI_ALIAS", "prism-local")
# 이름, 주소, 기밀 질문을 찾는 서버. gateway-api와 같은 값이어야 한다. 비어 있으면 검사하지 않는다
PII_URL = os.environ.get("PII_URL", "").rstrip("/")


def need_pii() -> None:
    """이름, 주소, 기밀 질문을 찾는 서버가 켜져 있는지 본다.

    꺼져 있을 때 이름이나 주소를 담으면 게이트웨이가 모든 질문을 막는다.
    """
    try:
        if PII_URL:
            httpx2.get(PII_URL + "/health/security", timeout=3).raise_for_status()
            return
    except (httpx2.HTTPError, httpx2.InvalidURL):
        pass
    raise HTTPException(503, "AI 모델 검사 서버 연결 필요. 연결 전에는 추가 불가")


def ask_gateway(path: str, body: dict, timeout: float) -> dict:
    return call_gateway(path, body, timeout)[0]


def call_gateway(path: str, body: dict, timeout: float) -> tuple[dict, httpx2.Headers]:
    """답과 응답 헤더. 헤더에는 라우터가 고른 모델이 있다"""
    if not GATEWAY_URL or not PRISM_KEY:
        raise HTTPException(503, "콘솔용 Prism 키 설정 필요")
    try:
        response = httpx2.post(
            GATEWAY_URL + path,
            json=body,
            headers={"Authorization": f"Bearer {PRISM_KEY}"},
            timeout=timeout,
        )
        data = response.json()
    except (httpx2.HTTPError, httpx2.InvalidURL, ValueError) as error:
        raise HTTPException(503, "게이트웨이 연결 실패. 잠시 후 다시 시도") from error
    if response.status_code == 200 and isinstance(data, dict):
        return data, response.headers
    error = data.get("error") if isinstance(data, dict) else None
    message = error.get("message") if isinstance(error, dict) else None
    if response.status_code == 401:
        # 그대로 401을 보내면 화면은 관리자의 로그인이 끝난 것으로 안다
        raise HTTPException(503, "콘솔용 Prism 키 확인 필요")
    status = response.status_code if response.status_code in (400, 429) else 502
    raise HTTPException(status, str(message or "게이트웨이 오류"))
