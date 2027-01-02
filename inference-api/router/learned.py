"""채점된 업무 요청으로 학습한 라우터(휴리스틱 학습).

글에서 보이는 특징 10개에 학습한 가중치를 곱해 저비용 모델로 충분할 가능성을 점수로 낸다.
특징은 사람이 정했고, 가중치는 저비용 모델의 답을 채점한 결과로 배웠다.
특징 계산을 바꾸면 learned.json도 다시 학습해야 한다.
작은 LLM(router-llm)의 답이 있으면 특징에 그 답을 더한 가중치(learned.json의 llm)로 판단한다.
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


LLM_FACTOR = "작은 LLM 판단"


@dataclass(frozen=True)
class CombinedWeights:
    """특징 10개와 작은 LLM의 답을 함께 보는 가중치."""

    version: str
    intercept: float
    mean: np.ndarray
    scale: np.ndarray
    weights: np.ndarray
    # 점수를 특징만 쓸 때의 눈금으로 옮기는 표. 그래야 기준값(콘솔의 단계)을 그대로 쓸 수 있다
    map_from: np.ndarray
    map_to: np.ndarray

    @staticmethod
    def inputs(text: str, p_yes: float) -> np.ndarray:
        p = min(max(p_yes, 1e-4), 1 - 1e-4)
        return np.append(features(text), np.log(p / (1 - p)))


@dataclass(frozen=True)
class LearnedRouter:
    version: str
    threshold: float
    intercept: float
    mean: np.ndarray
    scale: np.ndarray
    weights: np.ndarray
    llm: CombinedWeights | None = None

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
            llm=_combined(data["llm"]) if "llm" in data else None,
        )

    def score(self, text: str, p_yes: float | None = None) -> float:
        """0~1. 높을수록 저비용 모델로 충분할 가능성이 크다. p_yes는 작은 LLM이 '예'라고 할 확률."""
        text = text.strip()[:MAX_CHARS]
        if p_yes is None or self.llm is None:
            x = (features(text) - self.mean) / self.scale
            return _sigmoid(self.weights @ x + self.intercept)
        m = self.llm
        x = (m.inputs(text, p_yes) - m.mean) / m.scale
        return float(np.interp(_sigmoid(m.weights @ x + m.intercept), m.map_from, m.map_to))

    def factors(self, text: str, p_yes: float | None = None) -> dict[str, float]:
        """점수를 움직인 특징과 그 크기. 양수는 저비용 쪽, 음수는 고성능 쪽이다.

        글에 있는 특징만 담는다. 길이는 모든 글에 있으므로 보통 길이보다 길거나 짧은 만큼만 센다.
        특징의 이름과 크기뿐이라 질문 내용은 들어 있지 않다.
        """
        text = text.strip()[:MAX_CHARS]
        if p_yes is None or self.llm is None:
            names, values = FEATURES, features(text)
            mean, scale, weights = self.mean, self.scale, self.weights
        else:
            m = self.llm
            names, values = (*FEATURES, LLM_FACTOR), m.inputs(text, p_yes)
            mean, scale, weights = m.mean, m.scale, m.weights
        base = np.zeros(len(names))
        base[names.index("글 길이")] = mean[names.index("글 길이")]
        if LLM_FACTOR in names:
            base[names.index(LLM_FACTOR)] = mean[names.index(LLM_FACTOR)]
        moved = weights * (values - base) / scale
        return {name: round(float(v), 2) for name, v in zip(names, moved, strict=True) if abs(v) >= 0.01}


def _sigmoid(value: float) -> float:
    return float(1 / (1 + np.exp(-value)))


def _combined(data: dict) -> CombinedWeights:
    return CombinedWeights(
        version=data["version"],
        intercept=data["intercept"],
        **{key: np.array(data[key]) for key in ("mean", "scale", "weights", "map_from", "map_to")},
    )
