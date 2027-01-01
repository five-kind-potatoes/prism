import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from app import security
from app.learned import MAX_CHARS, LearnedRouter
from app.router import DifficultyRouter, RouteFeatures, load_router_from_env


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


def create_app(
    router_instance: DifficultyRouter | None = None,
    learned: LearnedRouter | None = None,
) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if router_instance is not None:
            app.state.router = router_instance
        else:
            app.state.router = load_router_from_env()
        app.state.learned = learned or (LearnedRouter.load() if router_instance is None else None)
        app.state.security = security.load()
        yield

    app = FastAPI(title="Prism Difficulty Router API", lifespan=lifespan)
    app.include_router(security.api)

    @app.get("/health")
    def health() -> dict[str, object]:
        r: DifficultyRouter | None = getattr(app.state, "router", None)
        if r is None:
            raise HTTPException(status_code=503, detail="라우터 모델이 아직 준비되지 않았습니다")
        return {
            "status": "ok",
            "service": "router-api",
            "fast_alias": r.fast_alias,
            "smart_alias": r.smart_alias,
            "seed_count": len(r.samples),
        }

    @app.post("/route", response_model=RouteResponse)
    def route(body: RouteRequest) -> RouteResponse:
        r: DifficultyRouter | None = getattr(app.state, "router", None)
        if r is None:
            raise HTTPException(status_code=503, detail="라우터 모델이 아직 준비되지 않았습니다")
        started = time.perf_counter()
        learned_result: dict[str, object] = {}
        vector = None
        model: LearnedRouter | None = app.state.learned
        if model is not None and body.query.strip():
            vector = r.encoder.encode([body.query.strip()[:MAX_CHARS]])[0]
            score = model.score(vector)
            learned_result = {
                "learned_alias": r.fast_alias if score >= model.threshold else r.smart_alias,
                "learned_score": round(score, 4),
                "learned_version": model.version,
            }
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
            vector,
        )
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

    return app


app = create_app()
