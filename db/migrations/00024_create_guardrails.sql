-- +goose Up
-- 가드레일. 검사 항목을 묶어 이름을 붙인 것이다. 예: 개인정보
-- 아직 게이트웨이는 이 표를 읽지 않는다. 실제 검사는 gateway-api 코드에 정해져 있다.
CREATE TABLE guardrails (
    id         BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name       TEXT        NOT NULL UNIQUE CHECK (name <> ''),
    version    INT         NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON COLUMN guardrails.version IS '저장할 때마다 1씩 늘어난다. 두 사람이 동시에 고치면 늦은 쪽을 거절하는 데 쓴다';

-- 가드레일에 든 검사 항목
CREATE TABLE guardrail_items (
    id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    guardrail_id   BIGINT NOT NULL REFERENCES guardrails (id) ON DELETE CASCADE,
    position       INT    NOT NULL,
    name           TEXT   NOT NULL CHECK (name <> ''),
    built_in       TEXT   CHECK (built_in IN ('rrn', 'card', 'key', 'phone', 'email', 'account', 'passport', 'license')),
    method         TEXT   NOT NULL CHECK (method IN ('shape', 'word', 'regex', 'ai')),
    find_values    TEXT[] NOT NULL DEFAULT '{}',
    extra_examples TEXT[] NOT NULL DEFAULT '{}',
    skip_values    TEXT[] NOT NULL DEFAULT '{}',
    action         TEXT   NOT NULL CHECK (action IN ('block', 'mask', 'log')),
    message        TEXT   NOT NULL DEFAULT '',
    -- 기본 제공 항목은 찾는 규칙이 코드에 있고, 직접 만든 항목은 찾을 내용이 있어야 한다
    CHECK ((built_in IS NULL) = (cardinality(find_values) > 0)),
    -- AI 판단은 어느 글자를 가릴지 알려 주지 않는다
    CHECK (method <> 'ai' OR action <> 'mask'),
    -- 항목끼리 이름을 바꿔도 저장되게 마지막에 확인한다
    UNIQUE (guardrail_id, name) DEFERRABLE INITIALLY DEFERRED,
    UNIQUE (guardrail_id, built_in) DEFERRABLE INITIALLY DEFERRED
);

COMMENT ON COLUMN guardrail_items.built_in IS '기본 제공 항목의 종류. 관리자가 직접 만든 항목은 비어 있다';
COMMENT ON COLUMN guardrail_items.method IS 'shape 번호 모양, word 단어, regex 정규식, ai AI 판단';
COMMENT ON COLUMN guardrail_items.find_values IS '번호 예시나 단어의 목록. 정규식과 AI 판단 기준은 하나만 담는다';
COMMENT ON COLUMN guardrail_items.extra_examples IS '기본 제공 항목에 관리자가 더한 번호 예시';
COMMENT ON COLUMN guardrail_items.skip_values IS '찾아도 그냥 두는 값';
COMMENT ON COLUMN guardrail_items.action IS 'block 막기, mask 가리기, log 기록만';
COMMENT ON COLUMN guardrail_items.message IS '막았을 때 직원에게 보일 안내';

-- 가드레일을 바꾼 기록. 가드레일을 지워도 남도록 이름을 함께 적는다.
CREATE TABLE guardrail_changes (
    id           BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    guardrail_id BIGINT      NOT NULL,
    guardrail    TEXT        NOT NULL,
    summary      TEXT        NOT NULL,
    reason       TEXT,
    employee_no  TEXT,
    name         TEXT        NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON COLUMN guardrail_changes.summary IS '바뀐 항목의 이름. 단어나 번호 예시는 적지 않는다';
COMMENT ON COLUMN guardrail_changes.name IS '바꾼 사람';

-- 지금 게이트웨이가 하는 검사와 같은 처리로 시작한다
INSERT INTO guardrails (name) VALUES ('개인정보'), ('회사 기밀');
INSERT INTO guardrail_items (guardrail_id, position, name, built_in, method, action, message)
SELECT guardrails.id, position, item, built_in, 'shape', action, item || ' 삭제 후 다시 질문'
FROM (VALUES
    ('개인정보', 1, '주민등록번호', 'rrn', 'block'),
    ('개인정보', 2, '카드번호', 'card', 'block'),
    ('개인정보', 3, '전화번호', 'phone', 'mask'),
    ('개인정보', 4, '이메일', 'email', 'mask'),
    ('개인정보', 5, '계좌번호', 'account', 'mask'),
    ('회사 기밀', 1, '비밀 키', 'key', 'block')
) AS first (guardrail, position, item, built_in, action)
JOIN guardrails ON guardrails.name = first.guardrail;

-- +goose Down
DROP TABLE guardrail_changes;
DROP TABLE guardrail_items;
DROP TABLE guardrails;
