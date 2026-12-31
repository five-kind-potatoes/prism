"""기밀 질문 모델을 학습해 pii-api가 읽는 파일 세 개(model.onnx, tokenizer.json, words.json)로 저장한다.

python train.py 학습.csv 저장할폴더
"""

import argparse
import csv
import json
import time
from pathlib import Path

import numpy as np
import torch
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from transformers import AutoModel, AutoTokenizer

BASE = "dragonkue/multilingual-e5-small-ko-v2"
WINDOW = 256  # pii-api/app/confidential.py의 WINDOW와 같아야 한다
EPOCHS, BATCH = 6, 16


def read(path: Path) -> tuple[list[str], list[int]]:
    with path.open(encoding="utf-8-sig", newline="") as file:
        rows = list(csv.DictReader(file))
    labels = {row["label"] for row in rows}
    if labels != {"기밀", "일반"}:
        raise SystemExit(f"label에는 기밀과 일반이 모두 있어야 함: {labels}")
    return [r["question"].strip() for r in rows], [
        int(r["label"] == "기밀") for r in rows
    ]


def train_words(questions: list[str], labels: list[int]) -> dict:
    """2~4글자 조각으로 기밀에 자주 나오는 단어를 배운다."""
    cut = TfidfVectorizer(analyzer="char_wb", ngram_range=(2, 4), sublinear_tf=True)
    model = LogisticRegression(C=10, class_weight="balanced", max_iter=2000)
    model.fit(cut.fit_transform(questions), labels)
    return {
        "vocab": {piece: int(at) for piece, at in cut.vocabulary_.items()},
        "idf": cut.idf_.tolist(),
        "coef": model.coef_[0].tolist(),
        "bias": float(model.intercept_[0]),
    }


class Meaning(torch.nn.Module):
    """문장의 뜻을 보고 기밀인 정도를 0~1로 매긴다."""

    def __init__(self, base: torch.nn.Module):
        super().__init__()
        self.base = base
        self.drop = torch.nn.Dropout(0.1)
        self.head = torch.nn.Linear(base.config.hidden_size, 1)

    def logits(self, input_ids, attention_mask):
        words = self.base(
            input_ids=input_ids, attention_mask=attention_mask
        ).last_hidden_state
        mask = attention_mask.unsqueeze(-1).to(words.dtype)
        return self.head(self.drop((words * mask).sum(1) / mask.sum(1))).squeeze(-1)

    def forward(self, input_ids, attention_mask):
        return torch.sigmoid(self.logits(input_ids, attention_mask))


def train_meaning(questions, labels, tokenizer, seed: int) -> Meaning:
    torch.manual_seed(seed)
    device = "cuda" if torch.cuda.is_available() else "cpu"
    # eager로 두어야 ONNX로 바꿀 수 있다
    model = Meaning(AutoModel.from_pretrained(BASE, attn_implementation="eager"))
    model.to(device).train()
    answers = torch.tensor(labels, dtype=torch.float, device=device)
    weight = (answers == 0).sum() / (answers == 1).sum()
    optimizer = torch.optim.AdamW(
        [
            {"params": model.base.parameters(), "lr": 5e-5},
            {"params": model.head.parameters(), "lr": 1e-3},
        ],
        weight_decay=0.01,
    )
    steps = (len(questions) + BATCH - 1) // BATCH * EPOCHS
    schedule = torch.optim.lr_scheduler.LambdaLR(
        optimizer,
        lambda i: min((i + 1) / (steps * 0.1), max(0, (steps - i) / (steps * 0.9))),
    )
    started = time.time()
    for epoch in range(EPOCHS):
        order = np.random.default_rng(100 * seed + epoch).permutation(len(questions))
        losses = []
        for at in range(0, len(order), BATCH):
            batch = order[at : at + BATCH]
            tokens = tokenizer(
                ["query: " + questions[i] for i in batch],
                return_tensors="pt",
                padding=True,
                truncation=True,
                max_length=WINDOW,
            ).to(device)
            loss = torch.nn.functional.binary_cross_entropy_with_logits(
                model.logits(tokens["input_ids"], tokens["attention_mask"]),
                answers[batch],
                pos_weight=weight,
            )
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.base.parameters(), 1)
            optimizer.step()
            schedule.step()
            optimizer.zero_grad()
            losses.append(loss.item())
        print(
            f"{epoch + 1}/{EPOCHS}회 loss {np.mean(losses):.3f} {time.time() - started:.0f}초",
            flush=True,
        )
    return model.cpu().eval()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "train", type=Path, help="question, label(기밀/일반) 열이 있는 CSV"
    )
    parser.add_argument("out", type=Path, help="새로 만들 폴더")
    parser.add_argument("--seed", type=int, default=1)
    args = parser.parse_args()
    questions, labels = read(args.train)
    args.out.mkdir(parents=True)  # 이미 있으면 멈춰 전에 만든 모델을 덮어쓰지 않는다

    words = train_words(questions, labels)
    (args.out / "words.json").write_text(
        json.dumps(words, ensure_ascii=False), encoding="utf-8"
    )
    tokenizer = AutoTokenizer.from_pretrained(BASE)
    model = train_meaning(questions, labels, tokenizer, args.seed)
    tokenizer.backend_tokenizer.save(str(args.out / "tokenizer.json"))
    sample = tokenizer("query: 안녕하세요", return_tensors="pt")
    torch.onnx.export(
        model,
        (sample["input_ids"], sample["attention_mask"]),
        str(args.out / "model.onnx"),
        input_names=["input_ids", "attention_mask"],
        output_names=["score"],
        dynamic_axes={
            "input_ids": {0: "batch", 1: "length"},
            "attention_mask": {0: "batch", 1: "length"},
        },
        opset_version=17,
        dynamo=False,
    )
    print(f"{args.out}에 저장함. evaluate.py로 점수를 확인하세요")


if __name__ == "__main__":
    main()
