import pytest
from fastapi.testclient import TestClient

from app.finder import EXACT_PLACE, join, spans_of
from app.main import create_app


def test_토큰의_답을_자리로_잇는다():
    offsets = [(0, 0), (0, 2), (2, 3), (4, 6), (7, 9), (10, 12), (0, 0)]
    labels = [0, 1, 2, 0, 3, 4, 0]
    assert spans_of(offsets, labels) == [(0, 3, "name"), (7, 12, "address")]
    # 앞이 비어 있어도 놓치지 않는다
    assert spans_of([(5, 7)], [2]) == [(5, 7, "name")]


def test_겹치게_나눈_조각을_합친다():
    spans = [(0, 5, "address"), (3, 9, "address"), (8, 10, "name"), (12, 15, "name")]
    assert join(spans + [(12, 15, "name")]) == [(0, 9, "address"), (12, 15, "name")]


@pytest.mark.parametrize("place", ["서울", "종로", "구리", "대전", "부산 해운대구", "경기도 성남시"])
def test_지역_이름만_있으면_주소가_아니다(place):
    assert not EXACT_PLACE.search(place)


@pytest.mark.parametrize("place", ["서울 강남구 역삼동", "테헤란로 12", "을지로", "한빛아파트", "세종대로 110"])
def test_사는_곳을_알_수_있으면_주소다(place):
    assert EXACT_PLACE.search(place)


def test_자리는_바이트로_센다():
    class Fake:
        def find(self, text):
            return [(2, 5, "name")] if "박지훈" in text else []

    with TestClient(create_app(Fake())) as client:
        answer = client.post("/find", json={"texts": ["a 박지훈", "안녕"]})
    assert answer.json() == {"found": [[{"kind": "name", "start": 2, "end": 11}], []]}
