-- 신청 표 3개. 증액 신청(A2-4~6)을 담는다. organizations, users 표가 먼저 있어야 한다.
-- 표 이름은 팀 명세 C3-4를 따랐다. approval_requests와 approval_steps는 고성능 업무, 보안 예외 신청도 함께 쓸 수 있다.
create table approval_requests (
  id bigint generated always as identity primary key,
  -- budget: 한도 증액. 다른 신청은 만들 때 종류를 더한다
  request_type varchar(20) not null,
  user_id bigint not null references users (id),
  -- 신청할 때의 조직. 처리하면 처리할 때의 조직으로 바꾼다. 대기 중에는 직원의 지금 조직을 따른다
  organization_id bigint not null references organizations (id),
  reason varchar(500) not null,
  status varchar(20) not null default 'pending',
  created_at timestamptz not null default now(),
  closed_at timestamptz,

  constraint approval_requests_type_check check (request_type in ('budget')),
  constraint approval_requests_reason_check check (btrim(reason) <> ''),
  constraint approval_requests_status_check check (
    status in ('pending', 'approved', 'rejected', 'canceled') and (status = 'pending') = (closed_at is null)
  )
);

-- 증액 신청은 한 사람이 한 번에 하나만 대기할 수 있다
create unique index approval_requests_pending_budget_idx on approval_requests (user_id)
  where request_type = 'budget' and status = 'pending';
create index approval_requests_created_idx on approval_requests (created_at desc);

create table budget_requests (
  approval_request_id bigint primary key references approval_requests (id),
  -- 지금 한도에 더할 금액
  requested_amount_krw numeric(12,2) not null,
  -- 승인한 금액. 신청 금액보다 줄일 수 있다
  approved_amount_krw numeric(12,2),
  -- this_month: 이번 달만, permanent: 계속
  period varchar(20) not null,
  -- 증액이 끝나는 날. "이번 달만"을 승인했을 때만 채운다
  ends_on date,

  constraint budget_requests_amount_check check (
    requested_amount_krw > 0 and requested_amount_krw <> 'NaN' and requested_amount_krw = trunc(requested_amount_krw)
    and (approved_amount_krw is null
      or (approved_amount_krw > 0 and approved_amount_krw <= requested_amount_krw and approved_amount_krw = trunc(approved_amount_krw)))
  ),
  constraint budget_requests_period_check check (period in ('this_month', 'permanent') and (ends_on is null or period = 'this_month'))
);

create table approval_steps (
  id bigint generated always as identity primary key,
  approval_request_id bigint not null references approval_requests (id),
  -- 대기 중인 단계 가운데 번호가 가장 작은 것이 지금 차례다
  step_order int not null,
  -- team_lead: 신청한 직원의 팀장, admin: AX 관리자
  approver_role varchar(20) not null,
  -- handed_over: 팀 한도가 부족해서 AX 관리자에게 넘김
  status varchar(20) not null default 'pending',
  decided_by bigint references users (id),
  -- 승인 의견이나 반려 사유
  comment varchar(500),
  decided_at timestamptz,

  unique (approval_request_id, step_order),
  constraint approval_steps_role_check check (approver_role in ('team_lead', 'admin')),
  constraint approval_steps_status_check check (
    status in ('pending', 'approved', 'rejected', 'handed_over')
    and (status = 'pending') = (decided_by is null) and (status = 'pending') = (decided_at is null)
  ),
  constraint approval_steps_reject_reason_check check (status <> 'rejected' or btrim(coalesce(comment, '')) <> '')
);
