-- +goose Up
-- 로그인이 잠긴 기록. login_failures는 10분이 지나면 지워지므로 보안총괄에서 볼 것은 여기에 남긴다.
-- 없는 아이디로 틀린 것은 남기지 않는다.
CREATE TABLE login_locks (
    id         BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id BIGINT      NOT NULL REFERENCES login_accounts (id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX login_locks_created_idx ON login_locks (created_at);

-- 보안총괄에서 관리자가 내린 판단. 처리할 일은 저장하지 않고 요청 기록, login_locks, 가드레일에서 그때그때 찾는다.
-- 고치거나 지우지 않는다. 되돌린 것도 새 줄로 남긴다.
CREATE TABLE security_reviews (
    id                BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    task_id           TEXT        NOT NULL,
    result            TEXT        NOT NULL CHECK (result IN (
        '확인 완료', '개인정보 맞음', '개인정보 아님', '계정 중지',
        '꺼진 상태 유지', '다시 열기')),
    task              JSONB       NOT NULL,
    seen_until        TIMESTAMPTZ,
    person            TEXT,
    reason            TEXT,
    suspended_through DATE,
    employee_no       TEXT,
    name              TEXT        NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX security_reviews_task_idx ON security_reviews (task_id, id DESC);
CREATE INDEX security_reviews_person_idx ON security_reviews (person);

COMMENT ON COLUMN security_reviews.task_id IS '무엇에 대한 판단인지. 예: info:emp-022:2026-12-30, login:3:2026-12-30, guard:rrn';
COMMENT ON COLUMN security_reviews.task IS '판단할 때 화면에 보인 내용. 질문 원문은 없다';
COMMENT ON COLUMN security_reviews.seen_until IS '이 시각까지의 일을 보고 판단했다. 그 뒤에 또 생기면 다시 처리할 일이 된다';
COMMENT ON COLUMN security_reviews.person IS '대상 직원의 사번';
COMMENT ON COLUMN security_reviews.reason IS '계정 중지의 사유';
COMMENT ON COLUMN security_reviews.suspended_through IS '계정 중지의 마지막 날. 비어 있으면 풀 때까지';
COMMENT ON COLUMN security_reviews.employee_no IS '판단한 사람. 비어 있으면 관리자 토큰을 쓴 프로그램이다';

-- 막은 요청은 전체에서 아주 적다. 보안총괄을 열 때마다 모든 요청을 훑지 않게 한다
CREATE INDEX request_logs_blocked_idx ON request_logs (created_at)
    WHERE error_code = 'personal_info_blocked';

-- +goose Down
DROP INDEX request_logs_blocked_idx;
DROP TABLE security_reviews;
DROP TABLE login_locks;
