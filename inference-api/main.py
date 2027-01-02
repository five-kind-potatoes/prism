"""모델을 돌리는 서버. 난이도 라우터(router)와 보안 모델(pii)은 서로 다른 모델이고, 메모리를 아끼려고 한 서버에서 돌린다."""

from contextlib import asynccontextmanager

from fastapi import FastAPI

import pii.api
import pii.model
import router.api
from router.learned import LearnedRouter
from router.llm_judge import LLMJudge, load_judge_from_env
from router.router import DifficultyRouter, load_router_from_env


def create_app(
    router_instance: DifficultyRouter | None = None,
    learned: LearnedRouter | None = None,
    judge: LLMJudge | None = None,
) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if router_instance is not None:
            app.state.router = router_instance
        else:
            app.state.router = load_router_from_env()
        app.state.learned = learned or (LearnedRouter.load() if router_instance is None else None)
        app.state.judge = judge or (load_judge_from_env() if router_instance is None else None)
        app.state.pii = pii.model.load()
        yield

    app = FastAPI(title="Prism Inference API", lifespan=lifespan)
    app.include_router(router.api.api)
    app.include_router(pii.api.api)
    return app


app = create_app()
