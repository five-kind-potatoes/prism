import numpy as np
from fastapi.testclient import TestClient

from app.learned import LearnedRouter
from app.main import create_app
from app.router import DifficultyRouter, RouteFeatures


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
    # 첫 번째 축(쉬운 단어)이면 점수 1, 아니면 0
    learned = LearnedRouter("test-v1", 0.5, 0.0, np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32))
    with TestClient(create_app(make_router(), learned)) as client:
        easy = client.post("/route", json={"query": "회의 안내 메일 써줘"}).json()
        assert (easy["alias"], easy["learned_alias"], easy["learned_score"]) == ("prism-fast", "prism-fast", 1.0)

        # 현재 라우터는 도구가 있으면 항상 고성능이지만, 학습한 라우터의 판단은 따로 남는다
        tools = client.post("/route", json={"query": "연차 신청해줘", "features": {"has_tools": True}}).json()
        assert (tools["alias"], tools["reason"], tools["learned_alias"]) == ("prism-smart", "tool_use", "prism-fast")

        empty = client.post("/route", json={"query": " "}).json()
        assert (empty["alias"], empty["learned_alias"]) == ("prism-smart", None)


def test_shipped_learned_model_matches_encoder_size():
    model = LearnedRouter.load()
    assert model.weights.shape == (384,)
    assert np.isfinite(model.score(np.zeros(384, dtype=np.float32)))


class CountingEncoder(FakeEncoder):
    def __init__(self) -> None:
        self.calls = 0

    def encode(self, texts: list[str]) -> np.ndarray:
        self.calls += 1
        return super().encode(texts)


def test_embedding_from_embed_is_reused_by_route():
    router = make_router()
    router.encoder = encoder = CountingEncoder()
    learned = LearnedRouter("test", 0.5, 0.0, np.array([1, 0, 0, 0], dtype=np.float32))
    query = "회의 안내 메일 써줘"
    with TestClient(create_app(router, learned)) as client:
        embedded = client.post("/embed", json={"query": query}).json()
        assert embedded["vector"] == [1.0, 0.0, 0.0, 0.0] and embedded["version"]
        reused = client.post("/route", json={"query": query, "vector": embedded["vector"]}).json()
        assert encoder.calls == 1
        fresh = client.post("/route", json={"query": query}).json()
        assert encoder.calls == 2
    reused.pop("latency_ms"), fresh.pop("latency_ms")
    assert reused == fresh


def test_rejects_bad_embedding_requests():
    with TestClient(create_app(make_router())) as client:
        assert client.post("/embed", json={"query": ""}).status_code == 422
        assert client.post("/route", json={"query": "안녕", "vector": [1.0]}).status_code == 422
