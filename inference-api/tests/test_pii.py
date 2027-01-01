import json
import math

import numpy as np
import pytest
from fastapi.testclient import TestClient
from tokenizers import Tokenizer, models, pre_tokenizers

from main import create_app
from pii import model
from pii.model import (
    EXACT_PLACE,
    SecurityModel,
    join,
    pieces,
    readable,
    spans_of,
    word_score,
)
from tests.test_router import make_router


class Session:
    """ "박지훈"을 이름으로, "세종대로", "110"을 주소로, "01012345678"을 전화번호로 답한다."""

    secret, fields, runs = 0.9, [0.8, 0.3], 0

    def __init__(self, *args, **kwargs):
        pass

    def run(self, names, inputs):
        Session.runs += 1
        answer = {1: 1, 2: 3, 3: 4, 4: 5}  # 단어 번호: 태그 번호
        ids = inputs["ids"][0]
        tags = np.zeros((1, len(ids), 7))
        for at, word in enumerate(ids):
            tags[0, at, answer.get(int(word), 0)] = 1
        return [tags, np.array([self.secret]), np.array([self.fields])]


@pytest.fixture
def folder(tmp_path, monkeypatch):
    vocab = {"[UNK]": 0, "박지훈": 1, "세종대로": 2, "110": 3, "01012345678": 4}
    tokenizer = Tokenizer(models.WordLevel(vocab, unk_token="[UNK]"))
    tokenizer.pre_tokenizer = pre_tokenizers.WhitespaceSplit()
    tokenizer.save(str(tmp_path / "tokenizer.json"))
    kinds = ("PERSON", "ADDRESS", "PHONE")
    labels = ["O"] + [begin + kind for kind in kinds for begin in ("B-", "I-")]
    files = {
        "labels.json": json.dumps(labels),
        "fields.json": json.dumps(["인사", "재무·실적"], ensure_ascii=False),
        "words.json": json.dumps({"vocab": {}, "idf": [], "coef": [], "bias": 0}),
        "chars.txt": "0123456789박지훈세종대로님",
    }
    (tmp_path / "model.onnx").touch()
    for name, body in files.items():
        (tmp_path / name).write_text(body, encoding="utf-8")
    monkeypatch.setattr(model.ort, "InferenceSession", Session)
    monkeypatch.setenv("SECURITY_MODEL_DIR", str(tmp_path))
    return tmp_path


def test_모르는_글자를_글자_수_그대로_바꾼다():
    known = set("0123456789a")
    assert readable("０①a 힣😀", known) == "01a 힣※"


def test_모델_하나로_자리와_점수와_분야를_답한다(folder):
    text = "박지훈 님 세종대로 110 01012345678"
    with TestClient(create_app(make_router())) as client:
        runs = Session.runs
        found = client.post("/find", json={"texts": [text]}).json()["found"][0]
        answer = client.post("/confidential", json={"text": text}).json()
        assert client.get("/health/security").status_code == 200
        assert Session.runs == runs + 1  # 같은 글은 한 번만 본다
    parts = [(f["kind"], text.encode()[f["start"] : f["end"]].decode()) for f in found]
    # 전화번호는 게이트웨이의 규칙이 찾으므로 돌려주지 않는다
    assert parts == [("name", "박지훈"), ("address", "세종대로 110")]
    assert answer == {"score": pytest.approx(0.7), "fields": ["인사"]}


def test_기밀이_아니면_분야를_붙이지_않는다(folder, monkeypatch):
    monkeypatch.setattr(Session, "secret", 0.2)
    assert SecurityModel(folder, 1).fields("박지훈") == []


def test_긴_글의_뒤에_있는_이름도_찾는다(folder):
    text = "가 " * 700 + "박지훈"
    assert SecurityModel(folder, 1).find(text) == [(1400, 1403, "name")]


NAMES = ["O", "B-name", "I-name", "B-address", "I-address"]


def test_토큰의_답을_자리로_잇는다():
    offsets = [(0, 0), (0, 2), (2, 3), (4, 6), (7, 9), (10, 12), (0, 0)]
    labels = [0, 1, 2, 0, 3, 4, 0]
    assert spans_of(offsets, labels, NAMES, 1) == [(0, 3, "name"), (7, 12, "address")]
    # 앞이 비어 있어도 놓치지 않는다
    assert spans_of([(5, 7)], [2], NAMES, 1) == [(5, 7, "name")]


def test_겹치게_나눈_조각을_합친다():
    spans = [(0, 5, "address"), (3, 9, "address"), (8, 10, "name"), (12, 15, "name")]
    assert join(spans + [(12, 15, "name")]) == [(0, 9, "address"), (12, 15, "name")]


@pytest.mark.parametrize("place", ["서울", "종로", "구리", "대전", "부산 해운대구", "경기도 성남시"])
def test_지역_이름만_있으면_주소가_아니다(place):
    assert not EXACT_PLACE.search(place)


@pytest.mark.parametrize("place", ["서울 강남구 역삼동", "테헤란로 12", "을지로", "한빛아파트", "세종대로 110"])
def test_사는_곳을_알_수_있으면_주소다(place):
    assert EXACT_PLACE.search(place)


def test_단어를_학습할_때와_똑같이_자른다():
    # scikit-learn의 TfidfVectorizer(analyzer="char_wb", ngram_range=(2, 4))가 낸 답
    assert pieces("A  매출") == {
        " a": 1, "a ": 1, " a ": 1,
        " 매": 1, "매출": 1, "출 ": 1, " 매출": 1, "매출 ": 1, " 매출 ": 1,
    }  # fmt: skip


def test_단어_점수():
    words = {"vocab": {"매출": 0, "출 ": 1}, "idf": [3, 4], "coef": [1, 2], "bias": 0}
    assert word_score("매출", words) == pytest.approx(1 / (1 + math.exp(-2.2)))
    assert word_score("안녕", words) == 0.5


@pytest.mark.parametrize("files", [{}, {"model.onnx": "깨진 파일"}])
def test_보안_모델이_없거나_깨져도_라우터는_답한다(files, monkeypatch, tmp_path):
    for name, body in files.items():
        (tmp_path / name).write_text(body, encoding="utf-8")
    monkeypatch.setenv("SECURITY_MODEL_DIR", str(tmp_path))
    with TestClient(create_app(make_router())) as client:
        assert client.get("/health").status_code == 200
        assert client.post("/route", json={"query": "안녕하세요"}).json()["alias"] == "prism-fast"
        # 200으로 답하면 게이트웨이가 가리지 못한 질문을 LLM에 보낸다
        assert client.post("/find", json={"texts": ["박지훈"]}).status_code == 503
        assert client.post("/confidential", json={"text": "가"}).status_code == 503
        assert client.get("/health/security").status_code == 503
