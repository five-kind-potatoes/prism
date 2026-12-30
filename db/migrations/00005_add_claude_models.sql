-- +goose Up
-- 가짜 Claude의 요금은 지어낸 값이다. 별칭을 옮기면 비용도 바뀌는지 볼 수 있게 fake-model과 다르게 정했다.
-- claude-haiku-5-5 요금 출처: https://platform.claude.com/docs/en/about-claude/pricing (2026-12-28 확인)
INSERT INTO models (provider, name, input_price, cached_price, cache_write_price, output_price, long_over, long_input_rate, long_output_rate)
VALUES ('fake-claude', 'fake-claude-model', 3, 0.3, 3.75, 6, NULL, 1, 1),
       ('anthropic', 'claude-haiku-5-5', 0.10, 0.01, 0.125, 0.50, 100000, 5, 5);

-- +goose Down
-- 별칭이 이 모델을 가리키고 있으면 실패한다. 먼저 다른 모델로 옮겨야 한다
DELETE FROM models WHERE (provider, name) IN (('fake-claude', 'fake-claude-model'), ('anthropic', 'claude-haiku-5-5'));
