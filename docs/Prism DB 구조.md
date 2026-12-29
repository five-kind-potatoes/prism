# Prism DB 구조

Prism이 PostgreSQL에 저장하는 테이블과 그 관계를 정리한 문서입니다. 공급사 추가까지 만든 것(마이그레이션 `00013`)을 기준으로 합니다. 원본 정의는 [db/migrations](../db/migrations/)에 있습니다.

## ERD

![팀, 키, 모델, 요청 기록 등 테이블 10개의 컬럼과 관계를 그린 ERD](images/db-erd.png)

글자가 작으면 [SVG 파일](images/db-erd.svg)을 열어 확대하세요.

아직 그림에 없는 `providers`는 `provider_keys.provider`가 가리키는 테이블입니다.

## 테이블

| 테이블 | 저장하는 것 | 단계 |
|---|---|---|
| `teams` | 팀, 월 예산과 초과 방식, 분당 한도 | 1, 4 |
| `api_keys` | 서비스에 발급한 Prism 키와 만료·폐기·교체 상태 | 1, 3, 4 |
| `request_logs` | AI 요청마다 한 줄씩 남기는 기록 | 1, 3, 4 |
| `models` | 실제로 호출하는 모델과 요금 | 2 |
| `model_aliases` | 서비스가 부르는 이름(별칭)과 연결된 모델 | 2 |
| `providers` | LLM 공급사의 이름과 관리자가 추가한 공급사의 주소 | 관리 화면 |
| `provider_keys` | 공급사의 원본 키 | 3 |
| `budget_alerts` | 예산의 80%를 넘었다는 알림 | 4 |
| `model_fallbacks` | 원래 모델이 실패했을 때 쓸 모델과 순서 | 4 |
| `budget_months` | 팀마다 한 달 동안 쓴 금액과 예약한 금액 | 보완 5 |
| `budget_holds` | 답변 중인 요청마다 한 줄씩 있는 예산 예약 | 보완 5 |

## 그림만으로 알기 어려운 규칙

**팀과 키**

- `api_keys.key_hash`에는 키의 SHA-256 해시만 있습니다. 키 원문은 저장하지 않습니다.
- 한 팀에서 지금 쓰는 키끼리는 이름이 겹칠 수 없습니다. 폐기하거나 교체한 키는 예외라서, 교체하는 동안 새 키와 옛 키가 같은 이름을 씁니다.
- `api_keys.allowed_aliases`가 비어 있으면 모든 별칭을 쓸 수 있습니다. 배열이라서 `model_aliases`와 외래 키로 연결되지 않습니다.
- `teams.on_limit`은 예산을 넘었을 때의 동작입니다. `block`은 차단, `downgrade`는 80%부터 `low_cost_alias`로 전환하고 100%에서 차단, `notify`는 알림만입니다. `downgrade`면 `low_cost_alias`가 꼭 있어야 합니다.

**모델**

- `models.is_enabled`가 꺼진 모델은 별칭에 연결할 수 없고 게이트웨이도 부르지 않습니다. 관리자 API로 등록한 모델은 꺼진 채로 시작합니다.
- `models`의 요금은 토큰 100만 개당 달러입니다. 입력이 `long_over`를 넘으면 요청 전체에 `long_*_rate` 배수를 곱합니다.
- `model_fallbacks`는 `position`이 작은 모델부터 씁니다. `task_name`이 빈 글자면 그 별칭의 기본 순서입니다.
- 별칭을 지우면 그 별칭의 `model_fallbacks`도 함께 지워집니다.
- `provider_keys`에는 암호화한 키만 있고, 암호를 푸는 마스터 키는 DB에 없습니다.
- `providers.base_url`은 관리자가 추가한 공급사에만 있습니다. `openai`와 `anthropic`의 주소는 게이트웨이 코드에 있습니다.
- `models.provider`는 외래 키가 아닙니다. 시험용 `fake`, `fake-claude`가 `providers`에 없기 때문이고, 등록할 때 콘솔 API가 확인합니다.

**예산**

- `budget_holds`의 한 줄은 답변 중인 요청 하나입니다. `id`는 요청 ID와 같고, 답변이 끝나면 지워지면서 `request_logs`에 기록됩니다.
- `budget_months.held_usd`는 그 팀과 달의 `budget_holds`를 더한 값과 같습니다. 두 값은 항상 함께 바뀝니다.
- 서버가 꺼져 6분 넘게 남은 예약은 최대 비용을 쓴 요청(`error_code`가 `server_stopped`)으로 기록합니다.

**기록과 알림**

- `request_logs`에는 질문과 답변 원문을 저장하지 않습니다. `personal_info`에도 찾은 번호의 종류와 개수만 남깁니다.
- `cost_usd`는 실제 비용이고, 계산할 수 없으면 비워 둡니다. `budget_usd`는 예산에서 뺀 금액이라 `cost_usd`보다 클 수 있습니다.
- `request_logs.model_alias`는 요청한 이름을 글자 그대로 남긴 것이며 외래 키가 아닙니다.
- `budget_alerts`는 팀, 달, 예산 금액이 같으면 한 번만 남습니다. 예산을 바꾸면 새 예산으로 다시 알립니다.
