"""채점된 업무 요청으로 학습한 라우터(휴리스틱 학습).

글에서 보이는 특징 10개에 학습한 가중치를 곱해 저비용 모델로 충분할 가능성을 점수로 낸다.
특징은 사람이 정했고, 가중치는 저비용 모델의 답을 채점한 결과로 배웠다.
특징 계산을 바꾸면 learned.json도 다시 학습해야 한다.
"""

import json
import re
from dataclasses import dataclass
from pathlib import Path

import numpy as np

# 학습한 글보다 훨씬 긴 글을 정규식으로 끝까지 훑지 않게 막는다. 1,200자 이상은 규칙이 먼저 고성능으로 보낸다
MAX_CHARS = 1500


def _words(pattern: str) -> re.Pattern[str]:
    return re.compile(pattern, re.I)


REASONING = _words(
    r"분석|비교|설계|증명|추론|최적화|전략|기획|단계별|디버그|구현|평가|원인|왜 |이유|analy|design|prove|implement|compare"
)
SIMPLE_TASK = _words(r"번역|요약|맞춤법|교정|유의어|뜻|정의|translate|summar")
CODE = _words(r"```|def |class |function|SELECT |import |</|\bsql\b|파이썬|코드|python|java")
CONSTRAINT = _words(
    r"하지 ?마|제외|반드시|이내|이상|이하|형식|표로|글자|정확히|조건|must|only|at least"
)
MATH = _words(r"계산|합계|평균|확률|수식|방정식|%|\d+\s*[+*/x×=]\s*\d+")
LIST_ITEM = re.compile(r"(?m)^\s*(?:[-*•]|\d+[.)])")

FEATURES = (
    "글 길이",
    "줄 수",
    "물음표",
    "숫자 비율",
    "제약 표현",
    "추론 단어",
    "쉬운 작업 단어",
    "코드",
    "계산",
    "목록",
)


def features(text: str) -> np.ndarray:
    """FEATURES 순서의 값."""
    return np.array(
        [
            np.log1p(len(text)),
            np.log1p(text.count("\n")),
            min(text.count("?"), 5),
            sum(c.isdigit() for c in text) / max(len(text), 1),
            min(len(CONSTRAINT.findall(text)), 6),
            min(len(REASONING.findall(text)), 6),
            bool(SIMPLE_TASK.search(text)),
            bool(CODE.search(text)),
            bool(MATH.search(text)),
            len(LIST_ITEM.findall(text)) > 1,
        ],
        dtype=np.float64,
    )


@dataclass(frozen=True)
class LearnedRouter:
    version: str
    threshold: float
    intercept: float
    mean: np.ndarray
    scale: np.ndarray
    weights: np.ndarray

    @classmethod
    def load(cls, path: Path = Path(__file__).with_name("learned.json")) -> "LearnedRouter":
        data = json.loads(path.read_text(encoding="utf-8"))
        if tuple(data["features"]) != FEATURES:
            raise ValueError("learned.json의 특징이 코드와 다릅니다")
        return cls(
            version=data["version"],
            threshold=data["threshold"],
            intercept=data["intercept"],
            mean=np.array(data["mean"]),
            scale=np.array(data["scale"]),
            weights=np.array(data["weights"]),
        )

    def score(self, text: str) -> float:
        """0~1. 높을수록 저비용 모델로 충분할 가능성이 크다."""
        x = (features(text.strip()[:MAX_CHARS]) - self.mean) / self.scale
        return float(1 / (1 + np.exp(-(self.weights @ x + self.intercept))))

    def factors(self, text: str) -> dict[str, float]:
        """점수를 움직인 특징과 그 크기. 양수는 저비용 쪽, 음수는 고성능 쪽이다.

        글에 있는 특징만 담는다. 길이는 모든 글에 있으므로 보통 길이보다 길거나 짧은 만큼만 센다.
        특징의 이름과 크기뿐이라 질문 내용은 들어 있지 않다.
        """
        base = np.zeros(len(FEATURES))
        base[FEATURES.index("글 길이")] = self.mean[FEATURES.index("글 길이")]
        moved = self.weights * (features(text.strip()[:MAX_CHARS]) - base) / self.scale
        return {name: round(float(v), 2) for name, v in zip(FEATURES, moved, strict=True) if abs(v) >= 0.01}
