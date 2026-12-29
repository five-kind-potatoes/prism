from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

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


def create_app(router_instance: DifficultyRouter | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if router_instance is not None:
            app.state.router = router_instance
        else:
            app.state.router = load_router_from_env()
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

    @app.post("/route", response_model=RouteResponse)
    def route(body: RouteRequest) -> RouteResponse:
        r: DifficultyRouter | None = getattr(app.state, "router", None)
        if r is None:
            raise HTTPException(status_code=503, detail="라우터 모델이 아직 준비되지 않았습니다")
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
        return RouteResponse(
            alias=decision.alias,
            difficulty=decision.difficulty,
            p_fast=decision.p_fast,
            max_sim=decision.max_sim,
            reason=decision.reason,
            matched_example=decision.matched_example,
            router_version=decision.router_version,
            latency_ms=decision.latency_ms,
        )

    return app


app = create_app()
