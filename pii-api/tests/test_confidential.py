import math

import pytest
from fastapi.testclient import TestClient

from app.confidential import pieces, word_score
from app.main import create_app


class Finds:
    def find(self, text):
        return []


class Scores:
    def score(self, text):
        return 0.87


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


def test_점수를_돌려준다():
    with TestClient(create_app(Finds(), Scores())) as client:
        answer = client.post("/confidential", json={"text": "3분기 매출"})
    assert answer.json() == {"score": 0.87}


def test_기밀_모델이_없어도_이름은_찾는다(monkeypatch, tmp_path):
    monkeypatch.setenv("CONFIDENTIAL_MODEL_DIR", str(tmp_path))
    with TestClient(create_app(Finds())) as client:
        assert client.post("/confidential", json={"text": "가"}).status_code == 503
        assert client.post("/find", json={"texts": ["가"]}).json() == {"found": [[]]}
