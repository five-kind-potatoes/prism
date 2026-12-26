"""프리즘 디폴트. 회사가 따로 정하기 전에 쓰는 규칙과 모델이다. 바꿀 때는 여기만 고친다."""

from dataclasses import replace

from app.model_store import ModelStore

# 난이도마다 어느 등급의 모델을 쓸지 정한다.
TIER_BY_DIFFICULTY = {"easy": "basic", "normal": "standard", "hard": "high", "hardest": "top"}

# 처음부터 등록해 둘 모델. 칸 순서: AI 회사, AI 회사가 부르는 이름, 화면에 보일 이름, 등급
# 등급이 같으면 위에 있는 모델이 먼저 쓰인다.
MODELS = [
    ("anthropic", "claude-haiku-5-5", "Claude Haiku 5.5", "basic"),
    ("anthropic", "claude-sonnet-5-6", "Claude Sonnet 5.6", "standard"),
    ("anthropic", "claude-opus-5-6", "Claude Opus 5.6", "high"),
    ("anthropic", "claude-fable-5-2", "Claude Fable 5.2", "top"),
    ("openai", "gpt-6-luna", "GPT-6 Luna", "basic"),
    ("openai", "gpt-6.2-sol", "GPT-6.2 Sol", "standard"),
    ("gemini", "gemini-4-carbon", "Gemini 4 Carbon", "high"),
    ("openai", "gpt-6.3-astra", "GPT-6.3 Astra", "top"),
]

# 왼쪽 모델이 응답하지 않을 때 오른쪽 모델을 쓴다.
# AI 회사 하나가 통째로 멈춰도 답할 수 있게 예비는 다른 회사 모델로 둔다.
BACKUPS = {
    "claude-haiku-5-5": "gpt-6-luna",
    "claude-sonnet-5-6": "gpt-6.2-sol",
    "claude-opus-5-6": "gemini-4-carbon",
    "claude-fable-5-2": "gpt-6.3-astra",
}

# 맞는 등급의 켜진 모델이 없을 때 쓰는 기본 모델
DEFAULT_MODEL = "claude-haiku-5-5"


def add_prism_models(store: ModelStore) -> None:
    """빈 저장소에 디폴트 모델을 켜진 채로 넣는다. 서버가 켜질 때 한 번 부른다."""
    added = {}
    for provider_id, name, display_name, tier in MODELS:
        added[name] = store.add(
            provider_id=provider_id, name=name, display_name=display_name, tier=tier,
            is_enabled=True, is_default=name == DEFAULT_MODEL,
        )
    for name, backup in BACKUPS.items():
        store.save(replace(added[name], backup_model_id=added[backup].id))
