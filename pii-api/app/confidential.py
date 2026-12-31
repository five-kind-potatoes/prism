import json
import math
import os
from collections import Counter
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

WINDOW = 256  # shortcut: 학습한 길이라 뒤는 문장 모델이 보지 못한다. 긴 문서를 붙인 질문이 많아지면 나눠 본다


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


class Scorer:
    """질문이 회사 기밀인 정도를 0~1로 매긴다. 문장의 뜻을 보는 모델과 단어를 보는 방법의 평균이다."""

    def __init__(self, folder: Path, threads: int):
        self.words = json.loads((folder / "words.json").read_text(encoding="utf-8"))
        self.tokenizer = Tokenizer.from_file(str(folder / "tokenizer.json"))
        self.tokenizer.enable_truncation(WINDOW)
        self.tokenizer.no_padding()
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        self.session = ort.InferenceSession(
            str(folder / "model.onnx"), options, providers=["CPUExecutionProvider"]
        )

    def score(self, text: str) -> float:
        tokens = self.tokenizer.encode("query: " + text.strip())
        meaning = self.session.run(
            None,
            {
                "input_ids": np.array([tokens.ids], dtype=np.int64),
                "attention_mask": np.array([tokens.attention_mask], dtype=np.int64),
            },
        )[0]
        return (float(meaning[0]) + word_score(text, self.words)) / 2


def load_scorer() -> Scorer | None:
    """모델 파일을 두지 않은 서버에서는 None이다. 이름과 주소는 그대로 찾는다."""
    folder = Path(os.environ.get("CONFIDENTIAL_MODEL_DIR", "/confidential"))
    if not (folder / "model.onnx").exists():
        return None
    return Scorer(folder, int(os.environ.get("PII_THREADS", "4")))
