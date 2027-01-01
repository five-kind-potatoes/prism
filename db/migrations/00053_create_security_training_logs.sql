-- +goose Up
-- 학습용 보안 로그를 남길지 정하는 설정. 행은 하나뿐이다
CREATE TABLE security_training_settings (
    id         BOOLEAN     PRIMARY KEY DEFAULT true CHECK (id),
    is_on      BOOLEAN     NOT NULL DEFAULT false,
    keep_days  INTEGER     NOT NULL DEFAULT 7 CHECK (keep_days BETWEEN 1 AND 7),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON COLUMN security_training_settings.keep_days IS '질문 원문을 두는 최대 기간. 사내 AI가 그 안에 확인하지 못하면 학습에 쓰지 않고 지운다';
INSERT INTO security_training_settings DEFAULT VALUES;

-- 사내 AI의 확인을 기다리는 질문 원문. 암호화해서 두고, 확인이 끝나면 바로 지운다
CREATE TABLE security_training_raws (
    id                 UUID        PRIMARY KEY,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    source             TEXT        NOT NULL CHECK (source IN ('chat', 'messages', 'responses')),
    result             TEXT        NOT NULL CHECK (result IN ('block', 'mask', 'log', 'pass')),
    confidential_score DOUBLE PRECISION CHECK (confidential_score BETWEEN 0 AND 1),
    sealed_question    BYTEA       NOT NULL,
    tries              INTEGER     NOT NULL DEFAULT 0,
    claimed_at         TIMESTAMPTZ
);
CREATE INDEX security_training_raws_created_at_idx ON security_training_raws (created_at);
COMMENT ON COLUMN security_training_raws.id IS 'request_logs.id와 같은 요청 번호. 먼저 저장될 수 있어 외래 키로 잇지 않는다';
COMMENT ON COLUMN security_training_raws.source IS 'chat은 챗봇과 서비스, messages는 Claude Code, responses는 Codex의 주소';
COMMENT ON COLUMN security_training_raws.result IS '이 질문만 보고 정한 처리. 지난 대화에서 걸린 것은 넣지 않는다';
COMMENT ON COLUMN security_training_raws.claimed_at IS '게이트웨이 한 대가 확인을 시작한 시각. 끝나지 않으면 5분 뒤에 다시 확인한다';

-- 확인이 끝난 학습용 문장. 개인정보를 가짜 값으로 바꾼 뒤 암호화한다
CREATE TABLE security_training_logs (
    id                 UUID        PRIMARY KEY,
    created_at         TIMESTAMPTZ NOT NULL,
    source             TEXT        NOT NULL,
    result             TEXT        NOT NULL,
    confidential_score DOUBLE PRECISION,
    is_confidential    BOOLEAN     NOT NULL,
    checked_by         TEXT        NOT NULL,
    checked_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    sealed_sample      BYTEA       NOT NULL
);
CREATE INDEX security_training_logs_created_at_idx ON security_training_logs (created_at, id);
COMMENT ON COLUMN security_training_logs.confidential_score IS '보안 모델이 매긴 기밀 점수';
COMMENT ON COLUMN security_training_logs.is_confidential IS '사내 AI가 확인한 답';
COMMENT ON COLUMN security_training_logs.checked_by IS '확인한 사내 AI 모델의 이름';

-- +goose Down
DROP TABLE security_training_logs;
DROP TABLE security_training_raws;
DROP TABLE security_training_settings;
