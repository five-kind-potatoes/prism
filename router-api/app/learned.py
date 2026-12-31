"""채점된 업무 요청으로 학습한 라우터. 질문 임베딩에 가중치를 곱해 저비용 모델로 충분할 가능성을 점수로 낸다."""

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

# 학습할 때 쓴 글 길이. 긴 글을 통째로 토큰화하지 않게 막는다
MAX_CHARS = 1500


@dataclass(frozen=True)
class LearnedRouter:
    version: str
    threshold: float
    intercept: float
    weights: np.ndarray

    @classmethod
    def load(cls, path: Path = Path(__file__).with_name("learned.json")) -> "LearnedRouter":
        data = json.loads(path.read_text(encoding="utf-8"))
        return cls(
            version=data["version"],
            threshold=data["threshold"],
            intercept=data["intercept"],
            weights=np.array(data["weights"], dtype=np.float32),
        )

    def score(self, vector: np.ndarray) -> float:
        """높을수록 저비용 모델로 충분할 가능성이 크다. 확률은 아니다."""
        return float(self.weights @ vector + self.intercept)
