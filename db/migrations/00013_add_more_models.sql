-- +goose Up
-- OpenAI와 Claude의 등급별 모델. 요금은 토큰 100만 개당 달러다. 이미 등록한 모델은 그대로 둔다.
-- 요금 출처 (2026-12-29 확인)
--   https://developers.openai.com/api/docs/pricing (캐시 저장은 30분 기준)
--   https://platform.claude.com/docs/en/about-claude/pricing (캐시 저장은 5분 기준)
INSERT INTO models (provider, name, input_price, cached_price, cache_write_price, output_price, long_over, long_input_rate, long_output_rate)
VALUES ('openai', 'gpt-6.3-astra', 8, 0.40, 10, 40, 272000, 2, 1.5),
       ('openai', 'gpt-6.2-sol', 2, 0.10, 2.50, 10, 272000, 2, 1.5),
       ('openai', 'gpt-6.1-terra', 1, 0.05, 1.25, 5, 272000, 2, 1.5),
       ('anthropic', 'claude-fable-5-2', 8, 0.20, 10, 40, NULL, 1, 1),
       ('anthropic', 'claude-opus-5-6', 4, 0.20, 5, 20, NULL, 1, 1),
       ('anthropic', 'claude-sonnet-5-6', 2, 0.10, 2.50, 10, NULL, 1, 1)
ON CONFLICT (provider, name) DO NOTHING;

-- +goose Down
-- 별칭이나 대체 순서에서 쓰고 있으면 실패한다. 먼저 다른 모델로 옮겨야 한다
DELETE FROM models WHERE (provider, name) IN (
    ('openai', 'gpt-6.3-astra'), ('openai', 'gpt-6.2-sol'), ('openai', 'gpt-6.1-terra'),
    ('anthropic', 'claude-fable-5-2'), ('anthropic', 'claude-opus-5-6'), ('anthropic', 'claude-sonnet-5-6'));
