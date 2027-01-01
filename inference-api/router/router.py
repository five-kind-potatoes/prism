from __future__ import annotations

import os
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import numpy as np
import onnxruntime as ort
from sklearn.linear_model import LogisticRegression
from tokenizers import Tokenizer

from router.seed_data import SEED_SAMPLES

ROUTER_VERSION = "e5-small-ko-v2-onnx-v1"


class TextEncoder(Protocol):
    def encode(self, texts: list[str]) -> np.ndarray:
        """텍스트 목록을 L2 정규화된 (N, D) float32 임베딩 행렬로 변환한다."""
        ...


@dataclass(frozen=True)
class RouteFeatures:
    char_len: int = 0
    line_count: int = 1
    has_code_block: bool = False
    code_lines: int = 0
    turn_count: int = 1
    ref_chars: int = 0
    has_tools: bool = False


@dataclass(frozen=True)
class RouteDecision:
    alias: str
    difficulty: str  # "easy" | "hard"
    p_fast: float
    max_sim: float
    reason: str
    matched_example: str
    router_version: str
    latency_ms: float


def _mean_pool_normalize(last_hidden: np.ndarray, attention_mask: np.ndarray) -> np.ndarray:
    mask = attention_mask[:, :, None].astype(np.float32)
    summed = (last_hidden * mask).sum(axis=1)
    counts = np.clip(mask.sum(axis=1), a_min=1e-9, a_max=None)
    pooled = summed / counts
    norms = np.linalg.norm(pooled, axis=1, keepdims=True)
    return (pooled / np.clip(norms, a_min=1e-9, a_max=None)).astype(np.float32)


class OnnxE5Encoder:
    """dragonkue/multilingual-e5-small-ko-v2 ONNX Runtime CPU 인코더."""

    def __init__(
        self,
        model_dir: Path,
        *,
        threads: int = 4,
        max_length: int = 256,
    ) -> None:
        onnx_path = model_dir / "model.onnx"
        if not onnx_path.exists():
            # 로컬 실험 아티팩트 이름도 함께 허용한다
            alt = model_dir / "model_fp32.onnx"
            if alt.exists():
                onnx_path = alt
            else:
                raise FileNotFoundError(f"ONNX 모델 파일이 없습니다: {onnx_path}")

        tok_path = model_dir / "tokenizer.json"
        if not tok_path.exists():
            raise FileNotFoundError(f"tokenizer.json이 없습니다: {tok_path}")

        self.tokenizer = Tokenizer.from_file(str(tok_path))
        self.tokenizer.enable_truncation(max_length=max_length)
        self.tokenizer.no_padding()

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, threads)
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        self.session = ort.InferenceSession(
            str(onnx_path),
            sess_options=opts,
            providers=["CPUExecutionProvider"],
        )

        # 첫 요청 지연을 없애기 위해 기동 시 웜업 추론을 1회 수행한다
        self.encode(["웜업 질문입니다"])

    def encode(self, texts: list[str]) -> np.ndarray:
        if not texts:
            return np.zeros((0, 384), dtype=np.float32)

        prefixed = [f"query: {t.strip()}" for t in texts]
        if len(prefixed) == 1:
            enc = self.tokenizer.encode(prefixed[0])
            ids = np.array([enc.ids], dtype=np.int64)
            mask = np.array([enc.attention_mask], dtype=np.int64)
            out = self.session.run(
                ["last_hidden_state"],
                {"input_ids": ids, "attention_mask": mask},
            )[0]
            return _mean_pool_normalize(out, mask)

        # 배치 인코딩(기동 시 시드 임베딩 생성용): 패딩 길이를 맞춰 한 번에 계산한다
        encodings = [self.tokenizer.encode(t) for t in prefixed]
        max_len = max(len(e.ids) for e in encodings)
        pad_id = self.tokenizer.token_to_id("<pad>")
        if pad_id is None:
            pad_id = 0

        ids = np.full((len(encodings), max_len), pad_id, dtype=np.int64)
        mask = np.zeros((len(encodings), max_len), dtype=np.int64)
        for i, e in enumerate(encodings):
            n = len(e.ids)
            ids[i, :n] = e.ids
            mask[i, :n] = e.attention_mask

        out = self.session.run(
            ["last_hidden_state"],
            {"input_ids": ids, "attention_mask": mask},
        )[0]
        return _mean_pool_normalize(out, mask)


class DifficultyRouter:
    """질문 난이도에 따라 prism-fast(저비용) vs prism-smart(고성능)을 고른다.

    1) 명백한 고복잡도 구조 신호(도구 호출, 긴 코드/첨부 문서)는 즉시 prism-smart
    2) 임베딩 기반 kNN + LogisticRegression 결합 확률 p_fast 계산
    3) 처음 보는 유형(OOD, max_sim < min_sim)이거나 확신이 낮으면 안전하게 prism-smart
    """

    def __init__(
        self,
        encoder: TextEncoder,
        samples: list[tuple[str, int]] | None = None,
        *,
        fast_alias: str = "prism-fast",
        smart_alias: str = "prism-smart",
        fast_threshold: float = 0.58,
        min_similarity: float = 0.40,
        knn_k: int = 7,
    ) -> None:
        self.encoder = encoder
        self.samples = list(samples if samples is not None else SEED_SAMPLES)
        self.fast_alias = fast_alias
        self.smart_alias = smart_alias
        self.fast_threshold = fast_threshold
        self.min_similarity = min_similarity
        self.knn_k = min(knn_k, len(self.samples))

        self.seed_texts = [text for text, _ in self.samples]
        self.seed_labels = np.array([label for _, label in self.samples], dtype=np.int32)
        # 한꺼번에 계산하면 그때 잡은 메모리(약 170MB)가 계속 남아서 하나씩 계산한다
        self.seed_matrix = np.vstack([self.encoder.encode([text]) for text in self.seed_texts])

        self.clf = LogisticRegression(max_iter=500, random_state=42)
        self.clf.fit(self.seed_matrix, self.seed_labels)

    def route(
        self,
        query: str,
        features: RouteFeatures | None = None,
        vector: np.ndarray | None = None,
    ) -> RouteDecision:
        """vector는 이미 계산한 질문 임베딩. 없으면 여기서 계산한다."""
        started = time.perf_counter()
        feat = features or RouteFeatures(
            char_len=len(query),
            line_count=max(1, query.count("\n") + 1),
            has_code_block="```" in query,
        )
        effective_char_len = max(feat.char_len, len(query))

        def finish(
            alias: str,
            difficulty: str,
            p_fast: float,
            max_sim: float,
            reason: str,
            matched: str = "",
        ) -> RouteDecision:
            elapsed = round((time.perf_counter() - started) * 1000.0, 2)
            return RouteDecision(
                alias=alias,
                difficulty=difficulty,
                p_fast=round(float(np.clip(p_fast, 0.0, 1.0)), 4),
                max_sim=round(float(max_sim), 4),
                reason=reason,
                matched_example=matched,
                router_version=ROUTER_VERSION,
                latency_ms=elapsed,
            )

        # 1. 명백한 고복잡도 구조 조건은 임베딩 전에 즉시 고성능으로 보낸다
        if feat.has_tools:
            return finish(self.smart_alias, "hard", 0.0, 1.0, "tool_use")
        if feat.code_lines >= 25 or effective_char_len >= 1200 or feat.ref_chars >= 2000:
            return finish(self.smart_alias, "hard", 0.05, 1.0, "complex_input")

        clean_query = query.strip()
        if not clean_query:
            return finish(self.smart_alias, "hard", 0.0, 0.0, "empty_query")

        # 2. 임베딩 생성 + 인메모리 kNN & 분류기 확률 계산
        q_vec = vector if vector is not None else self.encoder.encode([clean_query])[0]
        sims = self.seed_matrix @ q_vec
        best_idx = int(np.argmax(sims))
        max_sim = float(sims[best_idx])
        matched_example = self.seed_texts[best_idx]

        top_idx = np.argpartition(sims, -self.knn_k)[-self.knn_k :]
        top_sims = sims[top_idx]
        top_labels = self.seed_labels[top_idx]
        weights = np.exp((top_sims - top_sims.max()) * 14.0)
        knn_p_fast = float(np.sum(weights * top_labels) / np.sum(weights))

        clf_p_fast = float(self.clf.predict_proba(q_vec[None, :])[0, 1])
        p_fast = 0.55 * knn_p_fast + 0.45 * clf_p_fast

        # 코드 블록이나 긴 입력이 섞여 있으면 보수적으로 고성능 쪽 가중치를 준다
        if feat.has_code_block and feat.code_lines >= 6:
            p_fast -= 0.25
        elif feat.has_code_block:
            p_fast -= 0.12
        if effective_char_len >= 400:
            p_fast -= 0.15

        p_fast = float(np.clip(p_fast, 0.0, 1.0))

        # 3. 처음 보는 유형(OOD) 보호: 유사도가 너무 낮으면 안전하게 고성능 모델 선택
        if max_sim < self.min_similarity:
            return finish(
                self.smart_alias,
                "hard",
                p_fast,
                max_sim,
                "low_similarity_ood",
                matched_example,
            )

        if p_fast >= self.fast_threshold:
            return finish(
                self.fast_alias,
                "easy",
                p_fast,
                max_sim,
                "embedding_router",
                matched_example,
            )

        return finish(
            self.smart_alias,
            "hard",
            p_fast,
            max_sim,
            "embedding_router",
            matched_example,
        )


def load_router_from_env() -> DifficultyRouter:
    model_dir = Path(os.getenv("ROUTER_MODEL_DIR", "/model"))
    threads = int(os.getenv("ROUTER_THREADS", "4"))
    max_length = int(os.getenv("ROUTER_MAX_LENGTH", "256"))
    fast_alias = os.getenv("ROUTER_FAST_ALIAS", "prism-fast")
    smart_alias = os.getenv("ROUTER_SMART_ALIAS", "prism-smart")
    threshold = float(os.getenv("ROUTER_FAST_THRESHOLD", "0.58"))
    min_sim = float(os.getenv("ROUTER_MIN_SIMILARITY", "0.40"))

    encoder = OnnxE5Encoder(model_dir, threads=threads, max_length=max_length)
    return DifficultyRouter(
        encoder=encoder,
        fast_alias=fast_alias,
        smart_alias=smart_alias,
        fast_threshold=threshold,
        min_similarity=min_sim,
    )
