-- +goose Up
-- Auto Router(prism-auto) 설정. 행은 하나뿐이다
CREATE TABLE router_settings (
    id             BOOLEAN          PRIMARY KEY DEFAULT true CHECK (id),
    is_on          BOOLEAN          NOT NULL DEFAULT true,
    fast_threshold DOUBLE PRECISION,
    updated_at     TIMESTAMPTZ      NOT NULL DEFAULT now()
);
COMMENT ON COLUMN router_settings.is_on IS '끄면 prism-auto 요청은 모두 prism-smart로 간다';
COMMENT ON COLUMN router_settings.fast_threshold IS '학습한 라우터의 점수가 이 값 이상이면 prism-fast. 비어 있으면 라우터의 기본값';
INSERT INTO router_settings DEFAULT VALUES;

-- +goose Down
DROP TABLE router_settings;
