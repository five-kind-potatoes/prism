-- 임시 파일. 내 컴퓨터에서 한도 API를 켜 보기 위한 조직·사용자 표와 가짜 자료다.
-- 조직·사용자 담당의 진짜 표가 dev에 들어오면 이 파일을 지운다. AWS에는 절대 적용하지 않는다.
CREATE TABLE organizations (
    id        bigint PRIMARY KEY,
    parent_id bigint REFERENCES organizations (id),
    name      varchar(100) NOT NULL
);

CREATE TABLE users (
    id              bigint PRIMARY KEY,
    organization_id bigint NOT NULL REFERENCES organizations (id),
    name            varchar(100) NOT NULL,
    role            varchar(20) NOT NULL  -- admin(AX 관리자), team_lead(팀장), member(직원)
);

INSERT INTO organizations VALUES (1, NULL, '본사'), (2, 1, '개발팀'), (3, 1, '마케팅팀');
INSERT INTO users VALUES
    (1, 1, '관리자', 'admin'),
    (2, 2, '개발팀장', 'team_lead'),
    (3, 3, '마케팅팀장', 'team_lead'),
    (7, 2, '김개발', 'member'),
    (8, 2, '이개발', 'member'),
    (9, 3, '박마케팅', 'member');
