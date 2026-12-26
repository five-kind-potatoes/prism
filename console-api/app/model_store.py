"""등록한 모델과 라우팅 규칙을 보관하는 곳.

지금은 서버 메모리에 두므로 서버를 다시 켜면 지워진다.
DB 표가 정해지면 이 파일만 DB를 읽고 쓰는 코드로 바꾼다.
"""

from dataclasses import dataclass, replace
from threading import Lock
from typing import Literal

# 등급. 업무를 어느 등급으로 보낼지와 모델이 어느 등급인지에 같은 이름을 쓴다.
Tier = Literal["basic", "premium"]


# frozen은 만든 뒤에 값을 못 바꾸게 한다. 바꿀 때는 replace로 새로 만들어 save에 넘긴다.
@dataclass(frozen=True)
class Model:
    id: int
    provider_id: str  # AI 회사 번호. 예: openai
    name: str  # AI 회사가 부르는 모델 이름
    display_name: str  # 화면에 보일 이름
    tier: Tier  # basic(베이직) 또는 premium(프리미엄)
    is_enabled: bool = False  # 새로 등록한 모델은 꺼져 있다
    is_default: bool = False  # 맞는 라우팅 규칙이 없을 때 쓰는 모델. 하나만 둔다
    backup_model_id: int | None = None  # 이 모델이 응답하지 않을 때 대신 쓸 모델


class ModelStore:
    def __init__(self):
        # 확인하고 저장하는 사이에 다른 요청이 끼어들지 못하게 잠근다.
        # 부르는 쪽에서 with store.lock: 안에 넣어 쓴다.
        self.lock = Lock()
        self._models: dict[int, Model] = {}
        # 회사가 직접 정한 라우팅 규칙. (업무 번호, 등급)마다 모델 번호 하나를 둔다.
        # 여기 없는 칸은 프리즘 디폴트를 쓴다(app/prism_default.py).
        self.rules: dict[tuple[int, str], int] = {}

    def all(self) -> list[Model]:
        return list(self._models.values())

    def get(self, model_id: int) -> Model | None:
        return self._models.get(model_id)

    def add(self, **values) -> Model:
        # 모델을 지우는 기능이 없어서 개수에 1을 더하면 번호가 겹치지 않는다.
        model = Model(id=len(self._models) + 1, **values)
        self._models[model.id] = model
        return model

    def save(self, model: Model) -> None:
        # 기본 모델은 하나뿐이라, 새로 정하면 앞의 기본 모델은 풀린다.
        if model.is_default:
            for other in self.all():
                if other.is_default and other.id != model.id:
                    self._models[other.id] = replace(other, is_default=False)
        self._models[model.id] = model


store = ModelStore()
