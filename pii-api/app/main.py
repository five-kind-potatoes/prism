from contextlib import asynccontextmanager
from typing import Literal

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from app.confidential import Scorer, load_scorer
from app.finder import Finder, load


class Texts(BaseModel):
    texts: list[str]


class Question(BaseModel):
    text: str


class Score(BaseModel):
    score: float  # 0~1. 높을수록 회사 기밀에 가깝다


class Found(BaseModel):
    kind: Literal["name", "address"]
    # 글자 수가 아니라 UTF-8 바이트로 센 자리. 게이트웨이(Go)가 글을 바이트로 다룬다
    start: int
    end: int


class Result(BaseModel):
    found: list[list[Found]]  # texts와 순서가 같다


def create_app(finder: Finder | None = None, scorer: Scorer | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # 모델 파일이 없으면 여기서 오류가 나 서버가 켜지지 않는다
        app.state.finder = finder or load()
        app.state.scorer = scorer or load_scorer()
        yield

    app = FastAPI(title="Prism 이름·주소·기밀 찾기", lifespan=lifespan)

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok", "service": "pii-api"}

    @app.post("/find")
    def find(body: Texts) -> Result:
        """글마다 이름과 주소의 자리를 찾는다. 글은 저장하거나 로그에 남기지 않는다."""
        return Result(
            found=[
                [
                    Found(
                        kind=kind,
                        start=len(text[:start].encode()),
                        end=len(text[:end].encode()),
                    )
                    for start, end, kind in app.state.finder.find(text)
                ]
                for text in body.texts
            ]
        )

    @app.post("/confidential")
    def confidential(body: Question) -> Score:
        """질문이 회사 기밀인 정도를 매긴다. 글은 저장하거나 로그에 남기지 않는다."""
        if app.state.scorer is None:
            raise HTTPException(503, "기밀 모델 파일이 없음")
        return Score(score=app.state.scorer.score(body.text))

    return app


app = create_app()
