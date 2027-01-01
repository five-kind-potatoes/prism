from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from pii.model import SecurityModel


class Texts(BaseModel):
    texts: list[str]


class Question(BaseModel):
    text: str


class Score(BaseModel):
    score: float  # 0~1. 높을수록 회사 기밀에 가깝다
    fields: list[str]  # 기밀의 분야. 기밀이 아니면 비어 있다


class Found(BaseModel):
    kind: Literal["name", "address"]
    # 글자 수가 아니라 UTF-8 바이트로 센 자리. 게이트웨이(Go)가 글을 바이트로 다룬다
    start: int
    end: int


class Result(BaseModel):
    found: list[list[Found]]  # texts와 순서가 같다


api = APIRouter()


def model_of(request: Request) -> SecurityModel:
    if request.app.state.pii is None:
        raise HTTPException(503, "보안 모델이 켜져 있지 않음")
    return request.app.state.pii


@api.get("/health/security")
def health(request: Request) -> dict[str, str]:
    """콘솔과 배포가 본다. /health는 보안 모델이 없어도 정상이다."""
    model_of(request)
    return {"status": "ok"}


@api.post("/find")
def find(body: Texts, request: Request) -> Result:
    """글마다 이름과 주소의 자리를 찾는다. 글은 저장하거나 로그에 남기지 않는다."""
    model = model_of(request)
    return Result(
        found=[
            [
                Found(kind=kind, start=len(text[:start].encode()), end=len(text[:end].encode()))
                for start, end, kind in model.find(text)
            ]
            for text in body.texts
        ]
    )


@api.post("/confidential")
def confidential(body: Question, request: Request) -> Score:
    """질문이 회사 기밀인 정도를 매긴다. 글은 저장하거나 로그에 남기지 않는다."""
    model = model_of(request)
    return Score(score=model.score(body.text), fields=model.fields(body.text))
