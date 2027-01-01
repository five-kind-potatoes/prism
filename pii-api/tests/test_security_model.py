import json

import numpy as np
import pytest
from fastapi.testclient import TestClient
from tokenizers import Tokenizer, models, pre_tokenizers

from app import security_model
from app.main import create_app
from app.security_model import SecurityModel, readable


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
    for name, body in files.items():
        (tmp_path / name).write_text(body, encoding="utf-8")
    monkeypatch.setattr(security_model.ort, "InferenceSession", Session)
    monkeypatch.setenv("PII_MODEL_DIR", str(tmp_path))
    return tmp_path


def test_모르는_글자를_글자_수_그대로_바꾼다():
    known = set("0123456789a")
    assert readable("０①a 힣😀", known) == "01a 힣※"


def test_모델_하나로_자리와_점수와_분야를_답한다(folder):
    text = "박지훈 님 세종대로 110 01012345678"
    with TestClient(create_app()) as client:
        runs = Session.runs
        found = client.post("/find", json={"texts": [text]}).json()["found"][0]
        answer = client.post("/confidential", json={"text": text}).json()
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
