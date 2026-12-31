-- +goose Up
-- 서비스(연차 챗봇, 범용 채팅 등). 지금까지는 키에 적힌 이름일 뿐이었다.
-- 키를 교체하거나 새로 발급해도 서비스는 그대로라서, 한도와 사용액이 이어진다.
CREATE TABLE services (
    id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    team_id    BIGINT      NOT NULL REFERENCES teams (id),
    name       TEXT        NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (team_id, name)
);

COMMENT ON COLUMN services.team_id IS '서비스를 운영하는 팀';

-- 키 이름이 서비스 이름이었으므로, 팀과 이름이 같은 키를 서비스 하나로 묶는다
INSERT INTO services (team_id, name, created_at)
SELECT team_id, name, min(created_at) FROM api_keys GROUP BY team_id, name ORDER BY min(id);

-- 배포하는 동안 이전 버전의 콘솔이 발급한 키는 비어 있을 수 있다. 그래서 아직 NOT NULL로 만들지 않는다
ALTER TABLE api_keys ADD COLUMN service_id BIGINT REFERENCES services (id);
UPDATE api_keys k SET service_id = s.id FROM services s WHERE s.team_id = k.team_id AND s.name = k.name;
CREATE INDEX api_keys_service_idx ON api_keys (service_id);

COMMENT ON COLUMN api_keys.service_id IS '키를 쓰는 서비스. 요청 기록은 api_key_id를 거쳐 서비스를 찾는다';

-- +goose Down
ALTER TABLE api_keys DROP COLUMN service_id;
DROP TABLE services;
