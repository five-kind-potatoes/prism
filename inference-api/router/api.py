import time

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from router.learned import LearnedRouter
from router.llm_judge import LLMJudge
from router.router import DifficultyRouter, RouteFeatures


class RouteFeaturesPayload(BaseModel):
    char_len: int = Field(default=0, ge=0)
    line_count: int = Field(default=1, ge=1)
    has_code_block: bool = False
    code_lines: int = Field(default=0, ge=0)
    turn_count: int = Field(default=1, ge=1)
    ref_chars: int = Field(default=0, ge=0)
    has_tools: bool = False


class RouteRequest(BaseModel):
    query: str = ""
    features: RouteFeaturesPayload = Field(default_factory=RouteFeaturesPayload)


class RouteResponse(BaseModel):
    alias: str
    difficulty: str
    p_fast: float
    max_sim: float
    reason: str
    matched_example: str
    router_version: str
    latency_ms: float
    # 학습한 라우터의 판단. 아직 참고용이라 alias에는 반영하지 않는다
    learned_alias: str | None = None
    learned_score: float | None = None
    learned_version: str | None = None
    learned_threshold: float | None = None  # 점수가 이 값 이상이면 저비용
    learned_factors: dict[str, float] | None = None  # 점수를 움직인 특징. 양수는 저비용 쪽


api = APIRouter()

# DifficultyRouter가 모델의 판단과 상관없이 고성능으로 보내는 이유
RULE_REASONS = {"tool_use", "complex_input"}


@api.get("/health")
def health(request: Request) -> dict[str, object]:
    r: DifficultyRouter | None = getattr(request.app.state, "router", None)
    if r is None:
        raise HTTPException(status_code=503, detail="라우터 모델이 아직 준비되지 않았습니다")
    return {
        "status": "ok",
        "service": "inference-api",
        "fast_alias": r.fast_alias,
        "smart_alias": r.smart_alias,
        "seed_count": len(r.samples),
    }


@api.post("/route", response_model=RouteResponse)
def route(body: RouteRequest, request: Request) -> RouteResponse:
    r: DifficultyRouter | None = getattr(request.app.state, "router", None)
    if r is None:
        raise HTTPException(status_code=503, detail="라우터 모델이 아직 준비되지 않았습니다")
    started = time.perf_counter()
    decision = r.route(
        body.query,
        RouteFeatures(
            char_len=body.features.char_len,
            line_count=body.features.line_count,
            has_code_block=body.features.has_code_block,
            code_lines=body.features.code_lines,
            turn_count=body.features.turn_count,
            ref_chars=body.features.ref_chars,
            has_tools=body.features.has_tools,
        ),
    )
    learned_result: dict[str, object] = {}
    model: LearnedRouter | None = request.app.state.learned
    if model is not None and body.query.strip():
        judge: LLMJudge | None = request.app.state.judge
        p_yes = None
        # 고정 규칙에 걸린 요청은 어차피 고성능으로 가므로 묻지 않는다
        if judge is not None and model.llm is not None and decision.reason not in RULE_REASONS:
            p_yes = judge.ask(body.query)
        score = model.score(body.query, p_yes)
        learned_result = {
            "learned_alias": r.fast_alias if score >= model.threshold else r.smart_alias,
            "learned_score": round(score, 4),
            "learned_version": model.version if p_yes is None else model.llm.version,
            "learned_threshold": model.threshold,
            "learned_factors": model.factors(body.query, p_yes),
        }
    return RouteResponse(
        alias=decision.alias,
        difficulty=decision.difficulty,
        p_fast=decision.p_fast,
        max_sim=decision.max_sim,
        reason=decision.reason,
        matched_example=decision.matched_example,
        router_version=decision.router_version,
        latency_ms=round((time.perf_counter() - started) * 1000, 2),
        **learned_result,
    )
