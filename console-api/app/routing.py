"""업무와 난이도를 보고 쓸 모델을 고르는 규칙.

1. 회사가 그 칸에 정한 모델이 있으면 그 모델 (custom)
2. 없으면 프리즘 기본값에 적힌 등급의 모델 (prism)
3. 그 등급에 켜진 모델이 없으면 기본 모델 (default_model)
"""

from app.model_store import Model

# 프리즘 기본값. 난이도마다 어느 등급의 모델을 쓸지 정한다. 바꿀 때는 여기만 고친다.
PRISM_DEFAULT = {"easy": "basic", "normal": "basic", "hard": "high"}


def pick(models: list[Model], custom: Model | None, difficulty: str) -> tuple[Model | None, str]:
    """고른 모델과 고른 이유를 돌려준다. 쓸 모델이 하나도 없으면 모델 자리가 None이다."""
    if custom is not None:
        return custom, "custom"

    default = next((m for m in models if m.is_default), None)
    same_tier = [m for m in models if m.is_enabled and m.tier == PRISM_DEFAULT[difficulty]]
    if default in same_tier:
        return default, "prism"
    if same_tier:
        # 같은 등급이 여럿이면 먼저 등록한 모델을 쓴다.
        return min(same_tier, key=lambda m: m.id), "prism"
    return default, "default_model"
