-- +goose Up
-- 서비스마다 정하는 비용 줄이기. 모두 꺼진 채로 시작하고 전체 관리자가 켠다.
ALTER TABLE services
    ADD COLUMN answer_reuse TEXT NOT NULL DEFAULT 'off' CHECK (answer_reuse IN ('off', 'same', 'similar')),
    ADD COLUMN answer_reuse_minutes INTEGER NOT NULL DEFAULT 60 CHECK (answer_reuse_minutes BETWEEN 10 AND 1440),
    ADD COLUMN answer_reuse_version INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN keep_turns INTEGER CHECK (keep_turns BETWEEN 5 AND 100);
COMMENT ON COLUMN services.answer_reuse IS 'off는 항상 AI를 부른다. same은 같은 질문, similar는 말투만 다른 질문까지 저장한 답변을 다시 쓴다';
COMMENT ON COLUMN services.answer_reuse_minutes IS '답변을 저장해 두는 시간(분). 지나면 Redis에서 저절로 지워진다';
COMMENT ON COLUMN services.answer_reuse_version IS '설정을 바꾸거나 저장한 답변을 비울 때마다 1씩 는다. 번호가 다른 답변은 쓰지 않는다';
COMMENT ON COLUMN services.keep_turns IS '긴 대화에서 남길 최근 질문 수. 비어 있으면 줄이지 않는다';

ALTER TABLE request_logs
    ADD COLUMN answer_reuse TEXT CHECK (answer_reuse IN ('same', 'similar')),
    ADD COLUMN saved_usd NUMERIC(14, 8) CHECK (saved_usd >= 0),
    ADD COLUMN trimmed_turns INTEGER CHECK (trimmed_turns > 0);
COMMENT ON COLUMN request_logs.answer_reuse IS '저장한 답변을 다시 쓴 요청. same은 같은 질문, similar는 말투만 다른 질문. AI를 불렀으면 비어 있다';
COMMENT ON COLUMN request_logs.saved_usd IS '저장한 답변을 쓰지 않았다면 들었을 비용. 그 답변을 처음 만들 때 든 금액이다';
COMMENT ON COLUMN request_logs.trimmed_turns IS '대화가 길어 AI에 보내지 않은 앞부분의 질문 수';

-- +goose Down
ALTER TABLE request_logs DROP COLUMN answer_reuse, DROP COLUMN saved_usd, DROP COLUMN trimmed_turns;
ALTER TABLE services DROP COLUMN answer_reuse, DROP COLUMN answer_reuse_minutes, DROP COLUMN answer_reuse_version, DROP COLUMN keep_turns;
