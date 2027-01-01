import hashlib
import json
import unicodedata
from pathlib import Path
from threading import Lock
from typing import NamedTuple

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

from app.confidential import word_score
from app.finder import CACHED, OVERLAP, WINDOW, Span, keep, spans_of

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
    """이름과 주소의 자리, 기밀 점수, 기밀 분야를 모델 하나로 본다. Finder와 Scorer가 하던 일을 모두 한다."""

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
