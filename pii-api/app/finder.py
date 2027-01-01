import hashlib
import re
from pathlib import Path
from threading import Lock

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

# 모델이 토큰마다 고르는 답의 순서. 학습할 때와 같아야 한다
LABELS = ["O", "B-name", "I-name", "B-address", "I-address"]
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
    names: list[str] = LABELS,
    gap: int = 1,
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


class Finder:
    def __init__(self, folder: Path, threads: int):
        self.tokenizer = Tokenizer.from_file(str(folder / "tokenizer.json"))
        self.tokenizer.enable_truncation(WINDOW, stride=OVERLAP)
        self.tokenizer.no_padding()
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        self.session = ort.InferenceSession(
            str(folder / "model.onnx"), options, providers=["CPUExecutionProvider"]
        )
        # 챗봇은 지난 대화를 매번 함께 보낸다. 본 글을 다시 검사하지 않게 결과를 기억하고, 원문 대신 해시만 둔다
        self.cache: dict[bytes, list[Span]] = {}
        self.lock = Lock()

    def find(self, text: str) -> list[Span]:
        key = hashlib.sha256(text.encode()).digest()
        with self.lock:
            if key in self.cache:
                return self.cache[key]
        first = self.tokenizer.encode(text)
        spans: list[Span] = []
        for part in [first, *first.overflowing]:
            # 여러 조각을 한 번에 넣으면 INT8 모델의 답이 조금 달라져 하나씩 넣는다
            logits = self.session.run(
                None,
                {
                    "i": np.array([part.ids], dtype=np.int64),
                    "a": np.array([part.attention_mask], dtype=np.int64),
                },
            )[0]
            spans += spans_of(part.offsets, logits[0].argmax(-1).tolist())
        found = keep(text, spans)
        with self.lock:
            while len(self.cache) >= CACHED:
                del self.cache[next(iter(self.cache))]
            self.cache[key] = found
        return found
