-- 한도 표. 조직 월 한도(A2-2), 조직의 기본 한도와 개인 한도(A2-3)를 담는다.
-- organizations, users 표가 먼저 있어야 한다.
-- 한도를 바꾸면 줄을 고치지 않고 새 줄을 더한다. 쓴 금액은 여기 두지 않는다.
create table budgets (
  id bigint generated always as identity primary key,
  -- organization: 조직 월 한도, member_default: 조직의 기본 한도, user: 개인 한도
  budget_type varchar(20) not null,
  organization_id bigint references organizations (id),
  user_id bigint references users (id),
  -- 개인 한도에서 비어 있으면 "개인 한도를 지우고 기본 한도를 씀"이라는 뜻이다
  monthly_limit_krw numeric(12,2),
  -- 적용 시작 달. 그 달의 1일로 저장한다
  start_month date not null,
  created_by bigint not null references users (id),
  created_at timestamptz not null default now(),

  constraint budgets_target_check check (
    (budget_type in ('organization', 'member_default')
      and organization_id is not null and user_id is null)
    or (budget_type = 'user'
      and user_id is not null and organization_id is null)
  ),
  constraint budgets_limit_check check (
    case when monthly_limit_krw is null then budget_type = 'user' else monthly_limit_krw > 0 and monthly_limit_krw <> 'NaN' and monthly_limit_krw = trunc(monthly_limit_krw) end
  ),
  constraint budgets_start_month_check check (isfinite(start_month) and extract(day from start_month) = 1)
);

-- 지금 적용되는 한도 한 줄을 빨리 찾기 위한 색인
create index budgets_organization_idx on budgets (organization_id, budget_type, start_month desc, id desc);
create index budgets_user_idx on budgets (user_id, start_month desc, id desc);
