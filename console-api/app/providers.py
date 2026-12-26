"""모델을 등록할 때 고를 수 있는 AI 회사 목록.

게이트웨이의 gateway-api/internal/provider/catalog.json과 번호(id), 이름이 같아야 한다.
회사를 더하거나 빼면 두 곳을 같이 고친다. 어긋나면 tests/test_models.py가 실패한다.
"""

PROVIDERS = {
    "openai": "OpenAI",
    "anthropic": "Claude (Anthropic)",
    "gemini": "Gemini (Google)",
    "xai": "Grok (xAI)",
    "mistral": "Mistral",
    "deepseek": "DeepSeek",
    "groq": "Groq",
    "upstage": "Upstage",
    "openrouter": "OpenRouter",
    # OpenAI 채팅 형식을 받는 모델만 된다. Bedrock의 Claude는 이 형식을 받지 않는다.
    "bedrock": "Amazon Bedrock",
}
