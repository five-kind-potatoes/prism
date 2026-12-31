"""기밀 질문 모델에 점수를 매기게 한다. 계산은 검사 서버(pii-api)와 같은 코드로 한다.

python evaluate.py 모델폴더 --text "질문 한 줄"
python evaluate.py 모델폴더 시험.csv
"""

import argparse
import csv
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from app.confidential import Scorer  # noqa: E402

LINE = 0.7  # 게이트웨이가 기밀로 기록하는 점수(gateway-api의 confidentialLine)


def report(scores: np.ndarray, secret: np.ndarray, pairs: list[str]) -> None:
    for line in (0.5, LINE):
        guess = scores > line
        right = guess == secret
        text = (
            f"{line * 100:.0f}점 기준: 정확도 {right.mean():.1%}, "
            f"놓친 기밀 {(~guess & secret).sum()}/{secret.sum()}, "
            f"기밀로 잘못 본 일반 {(guess & ~secret).sum()}/{(~secret).sum()}"
        )
        if any(pairs):
            both = defaultdict(list)
            for pair, ok in zip(pairs, right):
                both[pair].append(ok)
            text += f", 짝을 둘 다 맞힘 {np.mean([all(v) for v in both.values()]):.1%}"
        print(text)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    parser.add_argument(
        "test", type=Path, nargs="?", help="question, label, pair(없어도 됨) 열의 CSV"
    )
    parser.add_argument("--text")
    args = parser.parse_args()
    if not args.text and not args.test:
        parser.error("시험.csv나 --text가 필요함")
    scorer = Scorer(args.model, threads=4)
    if args.text:
        print(f"{scorer.score(args.text) * 100:.0f}점")
        return
    with args.test.open(encoding="utf-8-sig", newline="") as file:
        rows = list(csv.DictReader(file))
    report(
        np.array([scorer.score(row["question"]) for row in rows]),
        np.array([row["label"] == "기밀" for row in rows]),
        [row.get("pair") or "" for row in rows],
    )


if __name__ == "__main__":
    main()
