# Prism DB 구조

Prism이 PostgreSQL에 저장하는 테이블과 그 관계를 정리한 문서입니다. MVP 피드백 반영까지 만든 것(마이그레이션 `00012`)을 기준으로 합니다. 원본 정의는 [db/migrations](../db/migrations/)에 있습니다.

## ERD

![팀, 키, 모델, 요청 기록 등 테이블 10개의 컬럼과 관계를 그린 ERD](images/db-erd.png)

글자가 작으면 [SVG 파일](images/db-erd.svg)을 열어 확대하세요. 그림은 `00012`까지라서, 아래 표에서 단계가 A로 시작하는 테이블은 그림에 없습니다.

## 테이블

| 테이블 | 저장하는 것 | 단계 |
|---|---|---|
| `teams` | 팀, 월 예산과 초과 방식, 분당 한도 | 1, 4 |
| `api_keys` | 서비스에 발급한 Prism 키와 만료·폐기·교체 상태 | 1, 3, 4 |
| `services` | 서비스와 월 한도 | A-1 |
| `answer_cache` | 뜻이 같은 질문에 다시 보낼 질문과 답변. `00040`에서 추가해 그림에는 없음 | A-5 |
| `request_logs` | AI 요청마다 한 줄씩 남기는 기록 | 1, 3, 4 |
| `models` | 실제로 호출하는 모델과 요금 | 2 |
| `model_aliases` | 서비스가 부르는 이름(별칭)과 연결된 모델 | 2 |
| `provider_keys` | OpenAI와 Anthropic의 원본 키 | 3 |
| `budget_alerts` | 팀 예산이나 조직 전체 예산(`is_org`)의 80%를 넘었다는 알림 | 4 |
| `model_fallbacks` | 원래 모델이 실패했을 때 쓸 모델과 순서 | 4 |
| `budget_months` | 팀마다 한 달 동안 쓴 금액과 예약한 금액 | 보완 5 |
| `service_budget_months` | 서비스마다 한 달 동안 쓴 금액과 예약한 금액 | A-1 |
| `account_budget_months` | 직원마다 한 달 동안 쓴 금액과 예약한 금액 | A-4 |
| `budget_holds` | 답변 중인 요청마다 한 줄씩 있는 예산 예약 | 보완 5 |
| `budget_requests` | 직원이 자기 한도를 올려 달라고 낸 신청과 처리 결과. `00038`에서 추가해 그림에는 없음 | 예산 신청 |

아래 표는 로그인과 권한을 만들며 `00015`와 `00016`에서 추가했습니다.

![직원 계정을 중심으로 직위, 권한, 로그인, 회사 로그인 테이블 11개의 관계를 그린 ERD](images/db-erd-login.png)

글자가 작으면 [SVG 파일](images/db-erd-login.svg)을 열어 확대하세요. 나중에 추가한 `console_roles`는 그림에 없습니다.

| 테이블 | 저장하는 것 |
|---|---|
| `login_accounts` | 로그인할 수 있는 직원. 사번, 이름, 이메일, 팀, 직위, 전체 관리자 여부 |
| `login_passwords` | 전체 관리자의 아이디와 비밀번호 해시. 직원 비밀번호를 켠 회사면 직원 것도 있음 |
| `login_sessions` | 로그인해 있는 브라우저 |
| `login_failures` | 비밀번호를 틀린 횟수 |
| `login_locks` | 로그인이 잠긴 기록 |
| `security_reviews` | 보안총괄에서 관리자가 내린 판단 |
| `login_settings` | 켜 둔 로그인 방식과 회사 로그인 연결 정보. 줄은 하나만 있음 |
| `company_logins` | 직원과 회사 계정의 연결 |
| `company_login_tries` | 회사 로그인 화면에서 돌아오기를 기다리는 시도 |
| `positions` | 직위. 정보일 뿐이고 콘솔 권한과 상관없음 |
| `console_roles` | 직원의 콘솔 역할(조직 관리자, 예산 관리자, 개발자, 보안 관리자, 감사자)과 맡은 조직. `00032`에서 추가 |
| `position_permissions`, `console_permissions` | 지금은 쓰지 않음. 배포 중에 이전 서버가 읽어서 남겨 두었고, 다음 배포에서 지움 |
| `admin_actions` | 누가 무엇을 바꿨는지 남긴 기록 |

## 그림만으로 알기 어려운 규칙

**팀과 키**

- `api_keys.key_hash`에는 키의 SHA-256 해시만 있습니다. 키 원문은 저장하지 않습니다.
- 한 팀에서 지금 쓰는 키끼리는 이름이 겹칠 수 없습니다. 폐기하거나 교체한 키는 예외라서, 교체하는 동안 새 키와 옛 키가 같은 이름을 씁니다.
- `api_keys.allowed_aliases`가 비어 있으면 모든 별칭을 쓸 수 있습니다. 배열이라서 `model_aliases`와 외래 키로 연결되지 않습니다.
- `teams.parent_id`는 위 조직입니다. 본부와 회사도 `teams`의 한 줄입니다. `org_line(번호)`는 그 조직부터 맨 위까지, `org_members(번호)`는 그 조직과 아래 모두를 돌려주는 DB 함수입니다.
- `teams.code`는 인사 시스템의 조직 코드입니다. `hr_synced_at`이 있는 조직과 직원은 파일로만 바꿉니다. 파일에서 빠지면 지우지 않고 `teams.closed_at`(없어진 조직)과 `login_accounts.left_at`(퇴사)에 시각을 적습니다.
- `teams.monthly_budget_usd`는 그 팀이 직접 내는 비용만, `teams.org_budget_usd`는 아래 조직까지 합친 비용을 막습니다. 뒤의 것이 비어 있으면 확인하지 않습니다.
- `teams.on_limit`은 예산을 넘었을 때의 동작입니다. `block`은 차단, `downgrade`는 80%부터 `low_cost_alias`로 전환하고 100%에서 차단, `notify`는 알림만입니다. `downgrade`면 `low_cost_alias`가 꼭 있어야 합니다.

**서비스**

- 서비스는 키를 발급할 때 등록됩니다. 팀과 이름이 같으면 같은 서비스라서, 키를 교체하거나 다시 발급해도 한도와 사용액이 이어집니다.
- `services.monthly_limit_usd`가 비어 있으면 한도가 없고 팀 예산만 확인합니다. `0`이면 모두 막습니다. 한도가 없어도 `service_budget_months`에는 사용액을 셉니다.
- `services.billed_to`가 `owner_team`이면 운영하는 팀이, `user_team`이면 질문한 직원의 팀이 비용을 냅니다. 분당 한도는 항상 운영하는 팀의 것을 씁니다.
- `api_keys.account_id`는 직원용 키의 주인입니다. 이 키는 팀마다 "직원용 키"라는 서비스 하나에 모입니다. 비용은 항상 주인의 팀이 냅니다.
- `request_logs`에는 서비스 칸이 없습니다. `api_key_id`로 키를 찾고, 키의 `service_id`로 서비스를 찾습니다.
- `services.cache_on`이 켜진 서비스만 `answer_cache`에 질문과 답변을 저장합니다. 기본은 꺼짐이고, 끄면 저장한 답변도 지웁니다.
- `answer_cache`는 서비스, 돈을 낸 팀, `scope`(별칭, 시스템 지시문, 참고 자료, 옵션을 합친 SHA-256)가 모두 같을 때만 다시 씁니다. `embedding`은 질문의 뜻을 나타내는 숫자 384개이며 pgvector 확장의 `vector` 형식입니다. 30일이 지난 줄은 게이트웨이가 한 시간마다 지웁니다.
- `api_keys.service_id`는 배포하는 동안 이전 버전의 콘솔이 발급한 키에서만 비어 있을 수 있습니다.

**모델**

- `models.is_enabled`가 꺼진 모델은 별칭에 연결할 수 없고 게이트웨이도 부르지 않습니다. 관리자 API로 등록한 모델은 꺼진 채로 시작합니다.
- `models`의 요금은 토큰 100만 개당 달러입니다. 입력이 `long_over`를 넘으면 요청 전체에 `long_*_rate` 배수를 곱합니다.
- `model_fallbacks`는 `position`이 작은 모델부터 씁니다. `task_name`이 빈 글자면 그 별칭의 기본 순서입니다.
- 별칭을 지우면 그 별칭의 `model_fallbacks`도 함께 지워집니다.
- `provider_keys`에는 암호화한 키만 있고, 암호를 푸는 마스터 키는 DB에 없습니다. 다른 테이블과 외래 키로 연결되지 않습니다.

**예산**

- `budget_holds`의 한 줄은 답변 중인 요청 하나입니다. `id`는 요청 ID와 같고, 답변이 끝나면 지워지면서 `request_logs`에 기록됩니다.
- `budget_months.held_usd`는 그 팀과 달의 `budget_holds`를 더한 값과 같습니다. 두 값은 항상 함께 바뀝니다. `service_budget_months.held_usd`도 서비스마다, `account_budget_months.held_usd`도 직원마다 똑같이 셉니다.
- 직원 한도는 `login_accounts.monthly_limit_usd`이고, 비어 있으면 `teams.default_user_limit_usd`를 씁니다. 둘 다 비어 있으면 한도가 없습니다. 조금이라도 남아 있으면 요청을 시작하므로 마지막 요청은 한도를 조금 넘을 수 있습니다.
- `budget_requests`에서 기다리는 신청(`pending`)은 한 사람에 하나입니다. 승인하면 `login_accounts.monthly_limit_usd`가 함께 바뀌고, 팀 예산은 그대로입니다. `team_id`는 처리한 때의 팀이고, 기다리는 동안에는 직원의 지금 팀을 맡은 사람이 처리합니다.
- 장부의 줄은 항상 직원, 서비스, 팀 순서로 잠그고, 위 조직은 그 뒤에 아래에서 위로 잠급니다. 위 조직은 장부가 따로 없어 아래 팀들의 `budget_months`를 더해 확인합니다. 순서가 섞이면 요청끼리 서로 기다리다 멈춥니다.
- 서버가 꺼져 6분 넘게 남은 예약은 최대 비용을 쓴 요청(`error_code`가 `server_stopped`)으로 기록합니다.

**로그인과 권한**

- 전체 관리자는 `login_accounts.role`이 `admin`인 사람이고, 나머지 역할은 `console_roles`에 있습니다. 줄이 없으면 콘솔에 들어올 수 없습니다. 맡은 조직의 아래 조직은 저장하지 않고 조직도에서 그때그때 찾습니다. 보안 관리자와 감사자는 회사 전체를 맡아 `team_id`가 비어 있습니다. 직원의 팀이 바뀌면 `console_roles`는 DB가 지웁니다.
- 비밀번호와 로그인 쿠키는 해시만 저장합니다. 비밀번호를 5번 틀리면 10분 동안 로그인할 수 없습니다.
- `login_settings.is_password_on`은 직원의 비밀번호 로그인입니다. 처음에는 꺼져 있고, 켰다가 끄면 직원의 `login_passwords`를 지웁니다.
- `login_accounts`에는 비밀번호나 회사 계정 번호가 없습니다. 로그인 방식을 바꿔도 직원과 권한은 그대로 씁니다.
- 회사 로그인은 처음 한 번만 사번이나 이메일로 직원을 찾고, 그다음부터는 `company_logins`에 남긴 회사의 고유 번호로 찾습니다. 이메일을 다른 사람이 물려받아도 이 직원으로 들어올 수 없습니다.
- `login_settings.encrypted_secret`은 공급사 키처럼 `PROVIDER_KEY_SECRET`으로 암호화합니다.
- `request_logs.user_id`에는 `login_accounts.employee_no`와 같은 값이 남지만 외래 키는 아닙니다. 다른 서비스가 보낸 직원 ID도 있기 때문입니다.

**기록과 알림**

- `request_logs.user_id`는 서비스가 보낸 직원 ID입니다. `login_accounts.employee_no`와 같으면 화면에 이름이 보입니다. 명단에 없는 직원의 요청도 기록하므로 외래 키로 연결하지 않습니다.
- `request_logs.team_id`는 돈을 낸 팀입니다. 키를 가진 팀과 다를 수 있습니다. `account_id`는 직원 한도에 들어간 요청에만 있습니다.
- `request_logs`에는 질문과 답변 원문을 저장하지 않습니다. `personal_info`에도 찾은 번호의 종류와 개수만 남깁니다.
- 저장한 답변을 보낸 요청은 `cost_usd`가 0이고, `cache_saved_usd`에 아낀 금액, `cache_similarity`에 저장한 질문과 비슷한 정도가 남습니다. 다른 요청은 두 칸이 비어 있습니다.
- `cost_usd`는 실제 비용이고, 계산할 수 없으면 비워 둡니다. `budget_usd`는 예산에서 뺀 금액이라 `cost_usd`보다 클 수 있습니다.
- `request_logs.model_alias`는 요청한 이름을 글자 그대로 남긴 것이며 외래 키가 아닙니다. `prism-auto`로 온 요청은 라우터가 고른 별칭을 여기에 남기고, 처음 부른 이름은 `requested_alias`에, 고른 이유는 `route_reason`에 남깁니다. 두 칸은 `00014`에서 추가해 위의 그림에는 없습니다.
- `budget_alerts`는 팀, 달, 예산 금액, 예산의 종류(`is_org`)가 같으면 한 번만 남습니다. 예산을 바꾸면 새 예산으로 다시 알립니다.
