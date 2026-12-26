"""프리즘 디폴트. 회사가 따로 정하기 전에 쓰는 규칙과 모델이다. 바꿀 때는 여기만 고친다."""

from dataclasses import replace

from app.model_store import ModelStore

# 난이도마다 어느 등급의 모델을 쓸지 정한다.
TIER_BY_DIFFICULTY = {"easy": "basic", "normal": "basic", "hard": "high", "hardest": "top"}

# 난이도와 상관없이 정해 둔 등급을 쓰는 분야. 코딩 업무(코드 작성, 코드 리뷰, 오류 원인 찾기, 설계 검토)가 여기 든다.
TIER_BY_FIELD = {"개발": "top"}

# 등급마다 쓸 모델과, 그 모델이 응답하지 않을 때 대신 쓸 예비 모델.
# AI 회사 하나가 통째로 멈춰도 답할 수 있게 예비는 다른 회사 모델로 둔다.
# 칸 순서: AI 회사, AI 회사가 부르는 이름, 화면에 보일 이름
MODELS = {
    "basic": {
        "main": ("anthropic", "claude-haiku-5-5", "Claude Haiku 5.5"),
        "backup": ("openai", "gpt-6-luna", "GPT-6 Luna"),
    },
    "high": {
        "main": ("anthropic", "claude-sonnet-5-6", "Claude Sonnet 5.6"),
        "backup": ("openai", "gpt-6.2-sol", "GPT-6.2 Sol"),
    },
    "top": {
        "main": ("anthropic", "claude-opus-5-6", "Claude Opus 5.6"),
        "backup": ("openai", "gpt-6.3-astra", "GPT-6.3 Astra"),
    },
}
# 맞는 등급의 모델이 없을 때 쓰는 기본 모델은 이 등급의 main으로 둔다.
DEFAULT_TIER = "basic"


def tier_for(field: str, difficulty: str) -> str:
    return TIER_BY_FIELD.get(field) or TIER_BY_DIFFICULTY[difficulty]


def add_prism_models(store: ModelStore) -> None:
    """빈 저장소에 디폴트 모델을 켜진 채로 넣는다. 서버가 켜질 때 한 번 부른다."""
    ids = {}
    # 등급이 같으면 먼저 등록한 모델이 쓰이므로 main을 모두 넣은 뒤에 예비를 넣는다.
    for role in ("main", "backup"):
        for tier, models in MODELS.items():
            provider_id, name, display_name = models[role]
            model = store.add(
                provider_id=provider_id, name=name, display_name=display_name, tier=tier, is_enabled=True,
                is_default=(role, tier) == ("main", DEFAULT_TIER),
            )
            ids[role, tier] = model.id
    for tier in MODELS:
        main = store.get(ids["main", tier])
        store.save(replace(main, backup_model_id=ids["backup", tier]))
