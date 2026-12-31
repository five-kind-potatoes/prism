-- +goose Up
-- AI 판단 항목마다 AI에 줄 시스템 프롬프트를 적는다. 비어 있으면 콘솔 화면의 기본 프롬프트를 쓴다.
ALTER TABLE guardrail_items
    ADD COLUMN system_prompt TEXT NOT NULL DEFAULT '',
    ADD CONSTRAINT guardrail_items_prompt_only_for_ai CHECK (method = 'ai' OR system_prompt = '');
COMMENT ON COLUMN guardrail_items.system_prompt IS 'AI 판단에만 쓴다. {판단 기준}, {제외할 값} 자리에는 그 항목의 값이 들어간다';

-- +goose Down
ALTER TABLE guardrail_items DROP COLUMN system_prompt;
