-- 임시 파일. 예상 추가 비용을 계산해 보기 위한 모델 표와 업무별 사용량 표다. create_high_tier_requests.sql 다음에 넣는다.
-- AI 모델관리(A4-3)와 게이트웨이의 진짜 표가 dev에 들어오면 이 파일을 지운다. AWS에는 절대 적용하지 않는다.
CREATE TABLE models (
    id               bigint PRIMARY KEY,
    name             varchar(100) NOT NULL,
    tier             varchar(20) NOT NULL,  -- basic(기본), high(고성능)
    is_active        boolean NOT NULL,
    input_price_krw  numeric(12,4) NOT NULL,  -- 토큰 100만 개의 가격
    output_price_krw numeric(12,4) NOT NULL
);

-- 직원이 한 달 동안 업무마다 쓴 양
CREATE TABLE work_usages (
    month         date NOT NULL,
    user_id       bigint NOT NULL REFERENCES users (id),
    work_type_id  bigint NOT NULL REFERENCES work_types (id),
    input_tokens  bigint NOT NULL,
    output_tokens bigint NOT NULL,
    used_krw      numeric(14,4) NOT NULL,
    PRIMARY KEY (month, user_id, work_type_id)
);

INSERT INTO models VALUES
    (1, '기본 모델(가짜)', 'basic', true, 1000, 5000),
    (2, '고성능 모델(가짜)', 'high', true, 3000, 15000);
