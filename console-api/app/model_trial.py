"""정책 화면에서 AI 모델 하나에 질문을 보내 실제 답변을 본다.

비용은 콘솔용 Prism 키의 팀 예산에서 빼고, AI 사용 기록에는 누가 시험했는지만 남는다. 질문은 남기지 않는다.
"""

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from app.auth import require_admin
from app.gateway import call_gateway
from app.guardrails import Trial, TrialResult, text, try_text

router = APIRouter(
    prefix="/policies", dependencies=[Depends(require_admin)], tags=["정책"]
)
# 시험 한 번에 드는 요금을 묶어 둔다
MAX_TOKENS = 800


class Question(Trial):
    model: text(100, 1)


class ModelAnswer(BaseModel):
    guard: TrialResult
    model: str | None = None  # 답한 모델. prism-auto면 라우터가 고른 것이다
    answer: str | None = None  # 검사에서 막으면 모델을 부르지 않아 비어 있다
    is_cut: bool = False  # 길이 제한에 걸려 끊겼는지


@router.post("/ask", summary="AI 모델 시험")
def ask_model(body: Question, request: Request) -> ModelAnswer:
    """저장하지 않은 검사 항목으로 먼저 검사하고, 통과한 글만 모델에 보낸다.

    게이트웨이는 저장된 정책으로 한 번 더 검사한다.
    """
    guard = try_text(Trial(text=body.text, items=body.items))
    if guard.result == "block":
        return ModelAnswer(guard=guard)
    actor = request.state.actor
    data, headers = call_gateway(
        "/v1/chat/completions",
        {
            "model": body.model,
            "messages": [{"role": "user", "content": guard.sent}],
            "max_completion_tokens": MAX_TOKENS,
            "prism": {"task": "정책 화면 모델 시험"}
            | ({"user": actor.employee_no} if actor.employee_no else {}),
        },
        timeout=90,
    )
    try:
        choice = data["choices"][0]
        answer = choice["message"]["content"] or ""
    except (KeyError, IndexError, TypeError) as error:
        raise HTTPException(502, "답변을 읽지 못함. 다시 시도") from error
    return ModelAnswer(
        guard=guard,
        model=headers.get("X-Prism-Routed-Alias") or body.model,
        answer=answer,
        is_cut=choice.get("finish_reason") == "length",
    )
