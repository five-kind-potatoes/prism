-- +goose Up
-- SQL로 넣은 모델은 켜진 채로, 관리자 API로 등록한 모델은 꺼진 채로 시작한다.
ALTER TABLE models ADD COLUMN is_enabled BOOLEAN NOT NULL DEFAULT true;

COMMENT ON COLUMN models.is_enabled IS '꺼진 모델은 별칭에 연결할 수 없고, gateway-api도 부르지 않는다';

-- +goose Down
ALTER TABLE models DROP COLUMN is_enabled;
