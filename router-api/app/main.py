import time
from contextlib import asynccontextmanager

import numpy as np
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from app.learned import MAX_CHARS, LearnedRouter
from app.router import (
    ROUTER_VERSION,
    DifficultyRouter,
    RouteFeatures,
    load_router_from_env,
)


class RouteFeaturesPayload(BaseModel):
    char_len: int = Field(default=0, ge=0)
    line_count: int = Field(default=1, ge=1)
    has_code_block: bool = False
    code_lines: int = Field(default=0, ge=0)
    turn_count: int = Field(default=1, ge=1)
    ref_chars: int = Field(default=0, ge=0)
    has_tools: bool = False


class EmbedRequest(BaseModel):
    query: str = Field(min_length=1)


class EmbedResponse(BaseModel):
    vector: list[float]
    version: str  # 모델이 바뀌면 달라진다. 버전이 다른 벡터끼리는 비교할 수 없다


class RouteRequest(BaseModel):
    query: str = ""
    # /embed가 돌려준 값. 있으면 다시 계산하지 않는다
    vector: list[float] | None = Field(default=None, min_length=1, max_length=4096)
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
        yield

    app = FastAPI(title="Prism Difficulty Router API", lifespan=lifespan)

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

    @app.post("/embed")
    def embed(body: EmbedRequest) -> EmbedResponse:
        """질문의 뜻을 벡터로 바꾼다. 게이트웨이가 시맨틱 캐시를 찾고, 없으면 /route에 다시 보낸다."""
        r: DifficultyRouter | None = getattr(app.state, "router", None)
        if r is None:
            raise HTTPException(status_code=503, detail="라우터 모델이 아직 준비되지 않았습니다")
        vector = r.encoder.encode([body.query.strip()[:MAX_CHARS]])[0]
        return EmbedResponse(vector=vector.tolist(), version=ROUTER_VERSION)

    @app.post("/route", response_model=RouteResponse)
    def route(body: RouteRequest) -> RouteResponse:
        r: DifficultyRouter | None = getattr(app.state, "router", None)
        if r is None:
            raise HTTPException(status_code=503, detail="라우터 모델이 아직 준비되지 않았습니다")
        started = time.perf_counter()
        learned_result: dict[str, object] = {}
        vector = None if body.vector is None else np.array(body.vector, dtype=np.float32)
        if vector is not None and vector.shape != r.seed_matrix[0].shape:
            raise HTTPException(status_code=422, detail="vector의 길이가 이 모델과 다릅니다")
        model: LearnedRouter | None = app.state.learned
        if model is not None and body.query.strip():
            if vector is None:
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
