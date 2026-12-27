-- 이번 달 쓴 금액의 합계표(제안). 게이트웨이만 쓰고 콘솔은 읽기만 한다.
-- 요청 기록을 저장하는 트랜잭션 안에서 함께 더한다. 원본은 항상 요청 기록이다.
create table monthly_usages (
  -- 요청을 받은 달(한국 시각)의 1일
  month date not null,
  -- 요청 당시의 조직. 인사이동 뒤에도 지난 금액은 옛 조직에 남는다
  organization_id bigint not null references organizations (id),
  user_id bigint not null references users (id),
  used_krw numeric(14,4) not null default 0,
  primary key (month, organization_id, user_id),

  constraint monthly_usages_month_check check (isfinite(month) and extract(day from month) = 1),
  constraint monthly_usages_used_check check (used_krw >= 0 and used_krw <> 'NaN')
);

create index monthly_usages_user_idx on monthly_usages (user_id, month);
