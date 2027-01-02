import math

import numpy as np
import pytest
from fastapi.testclient import TestClient

from main import create_app
from router.learned import FEATURES, LearnedRouter
from router.llm_judge import MAX_FAILURES, LLMJudge, probability_of_yes
from router.router import DifficultyRouter, RouteFeatures


class FakeEncoder:
    """테스트용 결정적 임베딩 인코더. 쉬운/어려운 단어를 서로 직교 축에 배치한다."""

    def encode(self, texts: list[str]) -> np.ndarray:
        vecs = []
        for t in texts:
            if "연차" in t or "번역" in t or "안녕" in t or "메일" in t:
                v = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
            elif "데드락" in t or "독소조항" in t or "설계" in t or "리뷰" in t:
                v = np.array([0.0, 1.0, 0.0, 0.0], dtype=np.float32)
            else:
                # 시드와 직교하는 OOD 벡터
                v = np.array([0.0, 0.0, 1.0, 0.0], dtype=np.float32)
            vecs.append(v)
        return np.stack(vecs, axis=0)


SAMPLE_SEEDS = [
    ("연차는 며칠 생기나요?", 1),
    ("반차 사용 기준 알려줘 연차", 1),
    ("영어로 번역해줘", 1),
    ("회의 안내 메일 써줘", 1),
    ("안녕하세요", 1),
    ("트랜잭션 데드락 원인 분석해줘", 0),
    ("계약서 독소조항 분석해줘", 0),
    ("분산 서킷 브레이커 아키텍처 설계해줘", 0),
    ("인증 미들웨어 보안 리뷰해줘", 0),
    ("멀티 AZ graceful shutdown 설계해줘", 0),
]


def make_router() -> DifficultyRouter:
    return DifficultyRouter(
        encoder=FakeEncoder(),
        samples=SAMPLE_SEEDS,
        fast_threshold=0.62,
        min_similarity=0.40,
        knn_k=3,
    )


def test_routes_easy_query_to_prism_fast():
    router = make_router()
    decision = router.route("연차 신청 방법 알려줘")
    assert decision.alias == "prism-fast"
    assert decision.difficulty == "easy"
    assert decision.reason == "embedding_router"
    assert decision.p_fast >= 0.58


def test_routes_hard_query_to_prism_smart():
    router = make_router()
    decision = router.route("PostgreSQL 데드락 가능성 분석해줘")
    assert decision.alias == "prism-smart"
    assert decision.difficulty == "hard"
    assert decision.reason == "embedding_router"


def test_falls_back_to_prism_smart_on_low_similarity_ood():
    router = make_router()
    decision = router.route("IFRS 17 보험부채 회계 분개 기준")
    assert decision.alias == "prism-smart"
    assert decision.reason == "low_similarity_ood"


def test_routes_tool_use_and_large_code_directly_to_prism_smart():
    router = make_router()
    tool_decision = router.route("안녕", RouteFeatures(has_tools=True))
    assert tool_decision.alias == "prism-smart"
    assert tool_decision.reason == "tool_use"

    code_decision = router.route("안녕", RouteFeatures(has_code_block=True, code_lines=30))
    assert code_decision.alias == "prism-smart"
    assert code_decision.reason == "complex_input"


def test_http_endpoints():
    app = create_app(router_instance=make_router())
    with TestClient(app) as client:
        health = client.get("/health")
        assert health.status_code == 200
        assert health.json()["status"] == "ok"

        res = client.post("/route", json={"query": "회의 안내 메일 써줘"})
        assert res.status_code == 200
        body = res.json()
        assert body["alias"] == "prism-fast"
        assert body["difficulty"] == "easy"


def test_learned_judgement_is_reported_without_changing_alias():
    # 쉬운 작업 단어가 있으면 점수가 1에 가깝고, 없으면 0에 가깝다
    weights = np.zeros(len(FEATURES))
    weights[FEATURES.index("쉬운 작업 단어")] = 20.0
    learned = LearnedRouter(
        "test-v1", 0.5, -10.0, np.zeros(len(FEATURES)), np.ones(len(FEATURES)), weights
    )
    with TestClient(create_app(make_router(), learned)) as client:
        easy = client.post("/route", json={"query": "회의 안내 메일 번역해줘"}).json()
        assert (easy["alias"], easy["learned_alias"], easy["learned_score"]) == ("prism-fast", "prism-fast", 1.0)

        # 현재 라우터는 도구가 있으면 항상 고성능이지만, 학습한 라우터의 판단은 따로 남는다
        tools = client.post("/route", json={"query": "연차 규정 요약해줘", "features": {"has_tools": True}}).json()
        assert (tools["alias"], tools["reason"], tools["learned_alias"]) == ("prism-smart", "tool_use", "prism-fast")

        empty = client.post("/route", json={"query": " "}).json()
        assert (empty["alias"], empty["learned_alias"]) == ("prism-smart", None)


def test_shipped_learned_model_prefers_simple_requests():
    model = LearnedRouter.load()
    simple = model.score("이 문장 영어로 번역해줘")
    hard = model.score("두 설계안을 비교 분석해서 표로 정리해줘. 반드시 5줄 이내로 써줘")
    assert 0 <= hard < model.threshold < simple <= 1


def test_factors_explain_the_score_without_the_question():
    model = LearnedRouter.load()
    text = "두 설계안을 비교 분석해줘. 반드시 표로 써줘"
    factors = model.factors(text)
    assert factors["추론 단어"] < 0 and factors["제약 표현"] < 0  # 고성능 쪽
    assert set(factors) <= set(FEATURES)
    assert "코드" not in factors  # 글에 없는 특징은 담지 않는다
    with TestClient(create_app(make_router(), model)) as client:
        body = client.post("/route", json={"query": text}).json()
    assert (body["learned_threshold"], body["learned_factors"]) == (model.threshold, factors)


class FakeJudge:
    def __init__(self, answer):
        self.answer, self.asked = answer, []

    def ask(self, text):
        self.asked.append(text)
        return self.answer


def test_small_llm_answer_moves_the_score_and_is_named_in_factors():
    model = LearnedRouter.load()
    text = "두 설계안을 비교 분석해줘"
    assert model.score(text, 0.99) > model.score(text, 0.01)
    assert model.factors(text, 0.99)["작은 LLM 판단"] > 0 > model.factors(text, 0.01)["작은 LLM 판단"]

    judge = FakeJudge(0.99)
    with TestClient(create_app(make_router(), model, judge)) as client:
        body = client.post("/route", json={"query": text}).json()
        assert (body["learned_version"], body["learned_score"]) == (model.llm.version, round(model.score(text, 0.99), 4))
        # 고정 규칙에 걸리면 묻지 않는다
        client.post("/route", json={"query": text, "features": {"has_tools": True}})
    assert judge.asked == [text]


def test_uses_features_only_when_small_llm_does_not_answer():
    model = LearnedRouter.load()
    with TestClient(create_app(make_router(), model, FakeJudge(None))) as client:
        body = client.post("/route", json={"query": "이 문장 번역해줘"}).json()
    assert (body["learned_version"], body["learned_score"]) == (model.version, round(model.score("이 문장 번역해줘"), 4))


def test_probability_of_yes_reads_the_first_token():
    top = [{"token": "예", "logprob": math.log(0.6)}, {"token": "아", "logprob": math.log(0.2)}]
    assert probability_of_yes(top) == pytest.approx(0.75)
    assert probability_of_yes([{"token": "**", "logprob": 0.0}]) is None


def test_stops_asking_for_a_while_after_repeated_failures(monkeypatch):
    calls = []

    def fail(*args, **kwargs):
        calls.append(1)
        raise TimeoutError

    monkeypatch.setattr("urllib.request.urlopen", fail)
    judge = LLMJudge("http://gpu:8001")
    assert [judge.ask("안녕") for _ in range(MAX_FAILURES + 2)] == [None] * (MAX_FAILURES + 2)
    assert len(calls) == MAX_FAILURES
