-- 고성능 업무 신청(C3-3, A3-12) 표 2개. create_budget_requests.sql이 먼저 있어야 한다.
alter table approval_requests drop constraint approval_requests_type_check;
alter table approval_requests add constraint approval_requests_type_check check (request_type in ('budget', 'high_tier'));

-- 직원이 고르는 업무. 팀 명세의 "업무 목록"이다
create table work_types (
  id bigint generated always as identity primary key,
  category varchar(50) not null,
  name varchar(100) not null,
  unique (category, name)
);

insert into work_types (category, name) values
  ('문서', '계약서·법률 문서 검토'), ('문서', '보고서·제안서 작성'), ('문서', '긴 문서 요약'), ('문서', '번역'),
  ('개발', '코드 작성'), ('개발', '코드 리뷰'), ('개발', '오류 원인 찾기'), ('개발', '설계 검토'),
  ('데이터', '데이터 분석·해석'), ('데이터', '수식·쿼리 작성'), ('데이터', '재무 자료 검토'),
  ('기획·마케팅', '시장 조사 정리'), ('기획·마케팅', '기획안 작성'), ('기획·마케팅', '광고 문구 작성'),
  ('고객 응대', '답변 초안 작성'), ('고객 응대', '불만 사례 분석'),
  ('인사·총무', '채용·평가 문서 작성'), ('인사·총무', '사내 규정 해석'),
  ('기타', '직접 설명 쓰기');

create table high_tier_requests (
  approval_request_id bigint primary key references approval_requests (id),
  work_type_id bigint not null references work_types (id),
  -- "기타"를 골랐을 때 직원이 쓴 업무 설명
  custom_work varchar(100),
  -- 직원이 원한 마지막 날
  requested_ends_on date not null,
  -- 승인한 마지막 날. 이 날까지 고성능 모델로 답한다. 승인하기 전에는 비어 있다
  ends_on date,

  constraint high_tier_requests_custom_work_check check (btrim(custom_work) <> '')
);

create index approval_requests_user_idx on approval_requests (user_id, request_type, status);
