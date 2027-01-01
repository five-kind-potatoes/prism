import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from app.confidential import Scorer
from app.finder import Finder
from app.security_model import SecurityModel


class Texts(BaseModel):
    texts: list[str]


class Question(BaseModel):
    text: str


class Score(BaseModel):
    score: float  # 0~1. 높을수록 회사 기밀에 가깝다
    fields: list[str] = []  # 기밀의 분야. 모델이 분야를 모르면 비어 있다


class Found(BaseModel):
    kind: Literal["name", "address"]
    # 글자 수가 아니라 UTF-8 바이트로 센 자리. 게이트웨이(Go)가 글을 바이트로 다룬다
    start: int
    end: int


class Result(BaseModel):
    found: list[list[Found]]  # texts와 순서가 같다


def load() -> tuple[Finder | SecurityModel, Scorer | SecurityModel | None]:
    """모델 폴더에 fields.json이 있으면 모델 하나로 모두 본다. 없으면 모델 두 개를 쓴다."""
    folder = Path(os.environ.get("PII_MODEL_DIR", "/model"))
    secrets = Path(os.environ.get("CONFIDENTIAL_MODEL_DIR", "/confidential"))
    threads = int(os.environ.get("PII_THREADS", "4"))
    if (folder / "fields.json").exists():
        model = SecurityModel(folder, threads)
        return model, model
    # 기밀 모델 파일을 두지 않은 서버에서도 이름과 주소는 그대로 찾는다
    has_secrets = (secrets / "model.onnx").exists()
    return Finder(folder, threads), Scorer(secrets, threads) if has_secrets else None


def create_app(
    finder: Finder | SecurityModel | None = None,
    scorer: Scorer | SecurityModel | None = None,
) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # 모델 파일이 없으면 여기서 오류가 나 서버가 켜지지 않는다
        app.state.finder, app.state.scorer = (finder, scorer) if finder else load()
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
        model = app.state.scorer
        fields = model.fields(body.text) if isinstance(model, SecurityModel) else []
        return Score(score=model.score(body.text), fields=fields)

    return app


app = create_app()
