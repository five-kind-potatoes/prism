-- +goose Up
-- Gemini 공급사 키 저장을 허용하고, 로컬·CI 시험용 가짜 Gemini 모델을 등록한다.
ALTER TABLE provider_keys DROP CONSTRAINT IF EXISTS provider_keys_provider_check;
ALTER TABLE provider_keys ADD CONSTRAINT provider_keys_provider_check
    CHECK (provider IN ('openai', 'anthropic', 'gemini'));

INSERT INTO models (provider, name, input_price, cached_price, cache_write_price, output_price, long_over, long_input_rate, long_output_rate)
VALUES ('fake-gemini', 'fake-gemini-model', 2, 0.20, 0, 5, NULL, 1, 1)
ON CONFLICT (provider, name) DO NOTHING;

-- +goose Down
-- 별칭이나 대체 순서에서 쓰고 있으면 실패한다. 먼저 다른 모델로 옮겨야 한다
DELETE FROM models WHERE provider = 'fake-gemini' AND name = 'fake-gemini-model';
DELETE FROM provider_keys WHERE provider = 'gemini';
ALTER TABLE provider_keys DROP CONSTRAINT IF EXISTS provider_keys_provider_check;
ALTER TABLE provider_keys ADD CONSTRAINT provider_keys_provider_check
    CHECK (provider IN ('openai', 'anthropic'));
