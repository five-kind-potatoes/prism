"""질문에서 이름과 주소를 찾고 회사 기밀인 정도를 매기는 보안 모델. 라우터와 메모리를 나눠 쓰려고 router-api가 함께 돌린다."""

import hashlib
import json
import logging
import math
import os
import re
import unicodedata
from collections import Counter
from pathlib import Path
from threading import Lock
from typing import Literal, NamedTuple

import numpy as np
import onnxruntime as ort
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel
from tokenizers import Tokenizer

WINDOW = 256  # 학습한 길이. 더 긴 글은 겹치게 나눠 본다
OVERLAP = 64
CACHED = 20_000

Span = tuple[int, int, str]  # 시작 글자, 끝 글자, 종류

# 숫자나 동·읍·면·리·로·길, 건물 이름이 있어야 사는 곳을 알 수 있다. "서울", "부산 해운대구"는 가리지 않는다
EXACT_PLACE = re.compile(
    r"\d|[가-힣]{2,}(?:동|읍|면|리|로|길)(?![가-힣])|아파트|빌라|빌딩|오피스텔|타워"
)


def spans_of(
    offsets: list[tuple[int, int]],
    labels: list[int],
    names: list[str],
    gap: int,
) -> list[Span]:
    """토큰마다 고른 답을 이어 이름과 주소의 자리로 바꾼다. gap은 이어진 것으로 볼 빈칸의 수다."""
    spans: list[Span] = []
    for (start, end), label in zip(offsets, labels, strict=True):
        if start == end or label == 0:  # [CLS] 같은 특수 토큰은 길이가 0이다
            continue
        begin, kind = names[label].split("-")
        last = spans[-1] if spans else None
        if begin == "I" and last and last[2] == kind and start - last[1] <= gap:
            spans[-1] = (last[0], end, kind)
        else:
            spans.append((start, end, kind))
    return spans


def join(spans: list[Span]) -> list[Span]:
    """겹치게 나눠 본 조각에서 두 번 찾은 것을 하나로 합친다. 종류가 다르면 먼저 시작한 것을 고른다."""
    joined: list[Span] = []
    for start, end, kind in sorted(spans):
        if joined and start < joined[-1][1]:
            if joined[-1][2] == kind:
                joined[-1] = (joined[-1][0], max(end, joined[-1][1]), kind)
            continue
        joined.append((start, end, kind))
    return joined


def keep(text: str, spans: list[Span]) -> list[Span]:
    """조각을 합치고, 지역 이름만 있는 주소를 뺀다."""
    return [
        s
        for s in join(spans)
        if s[2] == "name" or EXACT_PLACE.search(text[s[0] : s[1]])
    ]


def pieces(text: str) -> Counter[str]:
    """단어를 앞뒤 빈칸까지 넣어 2~4글자로 자른다. 학습에 쓴 scikit-learn의 char_wb와 같다."""
    found: Counter[str] = Counter()
    for word in text.lower().split():
        word = f" {word} "
        for size in (2, 3, 4):
            found.update(
                word[i : i + size] for i in range(max(1, len(word) - size + 1))
            )
            if len(word) <= size:  # 짧은 단어는 한 번만 센다
                break
    return found


def word_score(text: str, words: dict) -> float:
    weights = {
        at: (1 + math.log(count)) * words["idf"][at]
        for piece, count in pieces(text).items()
        if (at := words["vocab"].get(piece)) is not None
    }
    size = math.sqrt(sum(w * w for w in weights.values())) or 1
    total = sum(w / size * words["coef"][at] for at, w in weights.items())
    return 1 / (1 + math.exp(-(words["bias"] + total)))


KINDS = {"PERSON": "name", "ADDRESS": "address"}
LINE = 0.5  # 기밀과 분야의 점수가 모두 이것을 넘으면 분야 태그를 붙인다. 시험할 때 쓴 값이다


class Seen(NamedTuple):
    spans: list[Span]
    meaning: float
    fields: list[float]


def readable(text: str, known: set[str]) -> str:
    """모델이 모르는 글자를 아는 글자로 바꾼다. 학습할 때와 같아야 하고, 글자 수가 그대로라 자리가 어긋나지 않는다."""
    letters = []
    for letter in text:
        plain = unicodedata.normalize("NFKC", letter)
        if len(plain) == 1 and plain in known:
            letters.append(plain)
        elif letter.isspace() or letter in known:
            letters.append(letter)
        else:
            digit = unicodedata.numeric(letter, None)
            if digit is not None and digit == int(digit) and 0 <= digit <= 9:
                letters.append(str(int(digit)))
            else:
                letters.append(letter if "가" <= letter <= "힣" else "※")
    return "".join(letters)


class SecurityModel:
    """이름과 주소의 자리, 기밀 점수, 기밀 분야를 모델 하나로 본다."""

    def __init__(self, folder: Path, threads: int):
        def read(name: str) -> str:
            return (folder / name).read_text(encoding="utf-8")

        self.labels = json.loads(read("labels.json"))
        self.field_names = json.loads(read("fields.json"))
        self.words = json.loads(read("words.json"))
        self.known = set(read("chars.txt"))
        self.tokenizer = Tokenizer.from_file(str(folder / "tokenizer.json"))
        self.tokenizer.enable_truncation(WINDOW, stride=OVERLAP)
        self.tokenizer.no_padding()
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        self.session = ort.InferenceSession(
            str(folder / "model.onnx"), options, providers=["CPUExecutionProvider"]
        )
        # 챗봇은 지난 대화를 매번 함께 보내고, 새 질문은 자리와 점수를 따로 묻는다. 원문 대신 해시만 둔다
        self.cache: dict[bytes, Seen] = {}
        self.lock = Lock()

    def see(self, text: str) -> Seen:
        key = hashlib.sha256(text.encode()).digest()
        with self.lock:
            if key in self.cache:
                return self.cache[key]
        first = self.tokenizer.encode(readable(text, self.known))
        spans: list[Span] = []
        answers = []
        for part in [first, *first.overflowing]:
            # 여러 조각을 한 번에 넣으면 INT8 모델의 답이 조금 달라져 하나씩 넣는다
            tags, meaning, fields = self.session.run(
                None,
                {
                    "ids": np.array([part.ids], dtype=np.int64),
                    "mask": np.array([part.attention_mask], dtype=np.int64),
                },
            )
            labels = tags[0].argmax(-1).tolist()
            spans += spans_of(part.offsets, labels, self.labels, gap=3)
            answers.append((float(meaning[0]), fields[0].tolist()))
        # shortcut: 기밀은 긴 글의 앞부분만 본다. 긴 문서를 붙인 질문이 많아지면 나눠 본다
        named = [(s, e, KINDS[kind]) for s, e, kind in spans if kind in KINDS]
        seen = Seen(keep(text, named), *answers[0])
        with self.lock:
            while len(self.cache) >= CACHED:
                del self.cache[next(iter(self.cache))]
            self.cache[key] = seen
        return seen

    def find(self, text: str) -> list[Span]:
        return self.see(text).spans

    def score(self, text: str) -> float:
        return (self.see(text).meaning + word_score(text, self.words)) / 2

    def fields(self, text: str) -> list[str]:
        """기밀이면 재무·실적, 인사 같은 분야의 이름을 돌려준다."""
        seen = self.see(text)
        if seen.meaning <= LINE:
            return []
        return [
            n for n, s in zip(self.field_names, seen.fields, strict=True) if s > LINE
        ]


def load() -> SecurityModel | None:
    """모델 파일이 없거나 열 수 없으면 None이다. 그래도 라우터는 켜져야 한다."""
    folder = Path(os.environ.get("SECURITY_MODEL_DIR", "/security-model"))
    if not (folder / "model.onnx").exists():
        return None
    try:
        return SecurityModel(folder, int(os.environ.get("ROUTER_THREADS", "4")))
    except Exception:
        logging.getLogger("uvicorn.error").exception("보안 모델을 열지 못함: %s", folder)
        return None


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
    if request.app.state.security is None:
        raise HTTPException(503, "보안 모델이 켜져 있지 않음")
    return request.app.state.security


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
