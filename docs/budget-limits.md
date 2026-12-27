# Prism 예산 한도 DB·API 설계 초안

2026년 12월 27일 · 팀 검토 전 초안

조직 월 한도(A2-2)와 개인·기본 한도(A2-3)는 새 표 `budgets` 하나와 콘솔 API 6개로 만든다. 쓴 금액은 게이트웨이가 쓰는 월별 합계표에 따로 두어 빠르게 읽는다.

## 따른 규칙

저장소와 디스커션에 '네이밍 규칙'이나 ‘API 작성 규칙’이라는 문서는 없다. 대신 팀의 ERD·API 초안(#82)에 쓰인 방식을 기준으로 삼고, 거기 없는 것은 팀 MVP 명세와 `lim_dev` 브랜치 코드에서 가져왔다. #82는 팀 검토 전 제안이고, `lim_dev`는 아직 `dev`에 합쳐지지 않았다.

| 항목 | 이 설계에서 | 근거 |
| --- | --- | --- |
| 표와 칸 이름 | 영어 소문자와 밑줄, 표는 복수형 (`budgets`) | [#82](https://github.com/orgs/five-kind-potatoes/discussions/82) |
| 기본 칸 | `id`는 bigint 기본 키, `created_at`은 timestamptz, 만든 사람은 `created_by` | #82 |
| 다른 표를 가리키는 칸 | `organization_id`, `user_id` | #82 |
| 월 한도 칸 | `monthly_limit_` + 통화, numeric(12,2) | #82 `monthly_limit_usd` |
| 고치지 않고 새 줄 더하기 | 한도를 바꿔도 이전 줄을 남김 | #82 `routing_rules` |
| API 주소 | `/api/admin/` + 복수형 이름, 낱말 사이는 `-` | MVP 명세 A3-15\~A3-19 |
| 달 표시 | `YYYY-MM` | MVP 명세 C3-2 |
| 정하기와 되돌리기 | PUT으로 정하고 DELETE로 기본값으로 되돌림 | `lim_dev`의 라우팅 규칙 API |
| 401, 403, 404 | 로그인 안 함, 역할이 안 맞음, 다른 팀의 것 | #82 |
| 409, 422 | 규칙에 어긋남, 입력 형식이 틀림 | `lim_dev` |
| 파일 위치 | DB는 `db/migrations/`, 문서는 `docs/` | [#87](https://github.com/orgs/five-kind-potatoes/discussions/87) |
| 표마다 쓰는 담당은 하나 | `budgets`는 예산 담당만 쓰고 게이트웨이는 읽기만 함 | 5명 업무 나누기 엑셀 |

규칙이 서로 달라 하나를 고른 것:

- **통화:** #82는 달러, MVP 명세는 원이다. 더 최근인 명세를 따라 `_krw`로 했다.
- **다른 팀 직원의 한도를 바꾸려 할 때:** #82는 404, A2-3은 "권한 없음으로 안내"다. API 규칙인 #82를 따르고, 화면에는 권한이 없다고 안내한다.
- **오류 모양:** #82는 `error.code`와 `message`, `lim_dev`는 FastAPI 기본인 `detail`이다. 화면이 "한 번 더 묻기"를 구분하려면 코드가 필요해 #82를 골랐다.

규칙이 없어 제안한 것: 색인과 제약 이름(`budgets_user_idx`, `budgets_limit_check`), 마이그레이션 파일 이름(`create_budgets.sql`, 번호는 팀에서 정한 뒤 붙임).

## DB 표: budgets

한 줄이 "누구에게, 어느 달부터, 한 달에 얼마"를 뜻한다.

| 칸 | 타입 | 설명 |
| --- | --- | --- |
| `id` | bigint, PK | 번호 |
| `budget_type` | varchar(20) | `organization` 조직 월 한도, `member_default` 조직의 기본 한도, `user` 개인 한도 |
| `organization_id` | bigint, FK, 비워도 됨 | 앞의 두 종류일 때만 채움 |
| `user_id` | bigint, FK, 비워도 됨 | 개인 한도일 때만 채움 |
| `monthly_limit_krw` | numeric(12,2) | 한 달 한도(원). 0보다 커야 함. 개인 한도에서 비어 있으면 "개인 한도를 지움" |
| `start_month` | date | 적용 시작 달. 그 달 1일로 저장 |
| `created_by` | bigint, FK | 정한 사람 |
| `created_at` | timestamptz | 정한 시각 |

예시:

| id | budget\_type | organization\_id | user\_id | monthly\_limit\_krw | start\_month | 뜻 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | organization | 2 |  | 500000 | 2026-12-01 | 개발팀은 12월부터 월 50만 원 |
| 2 | member\_default | 2 |  | 30000 | 2026-12-01 | 개발팀 직원은 기본 3만 원 |
| 3 | user |  | 7 | 50000 | 2026-12-01 | 7번 직원만 5만 원 |
| 4 | organization | 2 |  | 600000 | 2027-01-01 | 개발팀은 1월부터 60만 원 |

### 지금 한도를 찾는 법

1. 시작 달이 이번 달이거나 그 전인 줄만 본다.
2. 그중 시작 달이 가장 늦은 줄을 쓴다. 시작 달이 같으면 나중에 더한 줄을 쓴다.
3. 개인 한도가 없거나 비어 있으면 소속 조직의 기본 한도를 쓴다.

4번 줄처럼 미리 넣어 둔 한도는 1월이 되면 저절로 적용되므로, 매월 1일에 한도를 바꾸는 작업이 필요 없다. 달은 한국 시각으로 센다.

### 쓴 금액을 따로 두는 이유

쓴 금액은 `budgets`가 아니라 게이트웨이가 쓰는 월별 합계표 `monthly_usages`에 둔다. 한 표에 한도와 쓴 금액을 함께 두면 콘솔과 게이트웨이가 같은 표를 쓰게 되어 "표마다 쓰는 담당은 하나"라는 약속이 깨진다. 그래서 직원 명세 C3-1에 적힌 `budget_periods`를 이 두 표로 나누는 것을 제안한다. 원본은 항상 요청 기록이며, 합계표는 요청 기록을 더해 다시 만들 수 있다.

PostgreSQL 16에서 표를 만들어 시험했다(팀은 17을 씀). 예약한 한도, 같은 달 변경, 개인 한도 지우기가 위 순서대로 동작했고 잘못된 값 8가지가 거절됐다. 조직과 사용자 표는 가짜로 넣었다.

## API 6개

| API | 하는 일 | AX 관리자 | 팀장 | 기능 |
| --- | --- | --- | --- | --- |
| `GET /api/admin/budgets/organizations?month=2026-12` | 조직별 한도 목록 | 가능 | 불가 | A2-2 |
| `PUT /api/admin/budgets/organizations/{organization_id}` | 조직 월 한도 정하기 | 가능 | 불가 | A2-2 |
| `PUT /api/admin/budgets/organizations/{organization_id}/member-default` | 조직의 기본 한도 정하기 | 가능 | 불가 | A2-3 |
| `GET /api/admin/budgets/users?organization_id=2&month=2026-12` | 한 조직의 직원별 한도 | 가능 | 자기 팀만 | A2-3 |
| `PUT /api/admin/budgets/users/{user_id}` | 개인 한도 정하기 | 가능 | 자기 팀만, 본인 제외 | A2-3 |
| `DELETE /api/admin/budgets/users/{user_id}` | 개인 한도를 지우고 기본 한도로 되돌리기 | 가능 | 자기 팀만, 본인 제외 | A2-3 |

`month`를 보내지 않으면 이번 달이다. 지난달은 고를 수 없다. 그때의 소속으로 계산해야 하는데 소속 기록이 아직 없기 때문이다. PUT과 DELETE는 바뀐 결과를 200으로 돌려준다. 작업 기록은 담당자의 함수가 나오면 남긴다.

### 조직별 한도 목록: `GET /api/admin/budgets/organizations`

```json
[
  {
    "organization_id": 1,
    "parent_id": null,
    "name": "본사",
    "monthly_limit_krw": 1000000,
    "start_month": "2026-12",
    "used_krw": 420000,
    "usage_percent": 42,
    "limit_step": 0,
    "allocated_krw": 800000,
    "unallocated_krw": 200000,
    "scheduled": []
  }
]
```

- `used_krw`: 하위 조직이 쓴 금액까지 더한 값. 원 아래는 올린다
- `allocated_krw`, `unallocated_krw`: 아래 조직에 나눠 준 금액과 아직 나눠 주지 않은 금액
- `limit_step`: 넘은 단계. 0, 80, 90, 100 중 하나
- `scheduled`: 앞으로 적용될 한도. 예: `[{"start_month": "2027-01", "monthly_limit_krw": 1200000}]`
- 한도가 없는 조직은 `monthly_limit_krw`가 null이다.

### 조직 월 한도 정하기: `PUT /api/admin/budgets/organizations/2`

```json
{ "monthly_limit_krw": 500000, "start_month": "2026-12", "is_confirmed": false }
```

한도를 이미 쓴 금액보다 낮추면 저장하지 않고 409 `confirmation_required`를 돌려준다. 화면이 "바로 막힙니다. 계속할까요?"라고 묻고, `is_confirmed`를 true로 바꿔 다시 보내면 저장된다.

### 기본 한도와 개인 한도 정하기

```json
{ "monthly_limit_krw": 50000, "is_confirmed": false }
```

A2-3의 입력에는 시작 달이 없으므로 항상 이번 달부터 적용한다. DELETE에서는 본문 대신 `?is_confirmed=true`를 붙인다.

### 직원별 한도: `GET /api/admin/budgets/users`

```json
{
  "organization": {
    "organization_id": 2,
    "name": "개발팀",
    "monthly_limit_krw": 500000,
    "member_default_krw": 30000
  },
  "users": [
    {
      "user_id": 7,
      "name": "김개발",
      "monthly_limit_krw": 50000,
      "source": "user",
      "used_krw": 41000,
      "usage_percent": 82,
      "limit_step": 80
    }
  ]
}
```

`source`는 그 한도가 어디서 왔는지다. `user`는 개인 한도, `member_default`는 조직의 기본 한도이고, 둘 다 없으면 null이다. 직원의 `used_krw`는 그 달에 다른 조직에서 쓴 금액도 더하므로, 직원들의 합이 조직의 `used_krw`와 다를 수 있다.

### 오류

```json
{ "error": { "code": "parent_limit_exceeded", "message": "하위 조직 한도의 합이 본사 한도보다 100,000원 많습니다." } }
```

| 상태 | code | 언제 |
| --- | --- | --- |
| 401 | `login_required` | 로그인하지 않음 |
| 403 | `permission_denied` | 역할이 맞지 않음, 팀장이 본인 한도를 바꿈 |
| 404 | `not_found` | 없는 조직이나 직원, 다른 팀의 것 |
| 409 | `parent_limit_exceeded` | 하위 조직 한도의 합이 상위 한도를 넘음 |
| 409 | `organization_limit_exceeded` | 개인 한도의 합이나 기본 한도가 조직 한도를 넘음 |
| 409 | `confirmation_required` | 이미 쓴 금액보다 낮춤 |
| 503 | `database_unavailable` | DB를 쓸 수 없음 |
| 422 | `invalid_request` | 금액이 0 이하, 지난달을 시작 달로 고름, 형식이 틀림 |

합계를 확인할 때 지킬 것:

- 조직에 한도가 없으면 한도가 있는 가장 가까운 상위 조직과 비교한다. 본사 100만 원, A본부 한도 없음, 그 아래 B팀이면 B팀에 500만 원을 줄 수 없다. 개인 한도와 기본 한도도 같다. `allocated_krw`도 이렇게 센다.
- 인사이동으로 합이 이미 넘어 있어도, 넘은 금액을 늘리지 않는 변경은 받는다.
- 상위 한도를 낮출 때도 같은 검사를 한다.
- 시작 달부터 예약된 달까지 모두 검사한다. 12월은 괜찮아도 1월에 넘을 수 있다.
- 두 사람이 동시에 저장해도 합이 넘지 않도록, 그 조직부터 맨 위 조직까지의 줄을 잠근 뒤 검사하고 저장한다.

## 속도

쓴 금액을 매번 요청 기록에서 더하면 느리고, 월별 합계표를 읽으면 1밀리초 안에 끝난다. 직원 1,000명, 조직 41개, 석 달 요청 300만 건(12월 100만 건)을 넣고 PostgreSQL 16에서 쟀다. 화면과 네트워크 시간은 빠진 DB 안의 시간이다.

| 하는 일 | 기록을 더함(색인 없음) | 기록을 더함(색인 있음) | 월별 합계표 |
| --- | --- | --- | --- |
| 질문마다 본인, 팀, 본사의 쓴 금액 확인 | 250ms | 136ms | 0.3ms |
| 조직별 쓴 금액(예산 화면, 홈) | 289ms | 180ms | 0.3ms |
| 한 팀의 직원별 쓴 금액 | 164ms | 4.4ms | 0.04ms |

한도를 찾는 데는 0.07ms가 걸려 `budgets`는 지금 구조와 색인으로 충분하다. 직원이 1만 명이어도 질문마다 하는 합계 확인은 1.4ms였다.

### 월별 합계표: monthly\_usages

| 칸 | 타입 | 설명 |
| --- | --- | --- |
| `month` | date, PK | 요청을 받은 달의 1일(한국 시각) |
| `organization_id` | bigint, PK, FK | 요청 당시의 조직 |
| `user_id` | bigint, PK, FK | 직원 |
| `used_krw` | numeric(14,4) | 그 달에 쓴 금액 |

- 게이트웨이만 쓰고 콘솔은 읽기만 한다.
- 답변 전에 예상 금액을 잡아 두는 기능(G4-2, G4-3)의 자리는 아직 없다. `used_krw`에 섞으면 쓴 금액이 부풀므로 따로 두어야 하고, 위치는 게이트웨이 담당과 정한다.
- 요청 기록을 저장하는 트랜잭션 안에서 함께 더한다. 동시에 요청 8만여 건을 넣었을 때 기록의 합과 합계표가 정확히 같았다.
- 조직과 본사의 합계는 따로 저장하지 않고 직원 줄을 더해 구한다. 본사 합계를 한 줄에 저장하면 모든 요청이 그 줄을 차례로 기다린다. 32개가 동시에 올 때 직원 줄만 더하면 초당 약 2만 2천 건, 조직과 본사 줄까지 더하면 약 5천 건을 처리했다.

### API에서 지킬 것

- 화면 하나에 API 하나. 한도, 쓴 금액, 나눠 준 금액을 한 번에 돌려준다.
- 조직마다 DB를 다시 부르지 않고 쿼리 하나로 모두 읽는다. 조직 41개의 한도와 쓴 금액을 한 번에 읽는 데 0.5ms가 걸렸다.
- DB 연결은 요청마다 새로 열지 않고 연결 풀로 다시 쓴다. 매번 열면 1.6ms, 다시 쓰면 0.04ms였다. 비밀번호와 암호화 연결이 붙는 AWS에서는 차이가 더 커진다.
- 게이트웨이는 AI의 답을 기다리는 동안 DB 트랜잭션을 열어 두지 않는다.

### Redis는 그다음

이 정도 규모에서는 PostgreSQL만으로 충분히 빠르다. 팀 명세(G7-1, G7-3)의 Redis는 요청이 더 늘 때 게이트웨이 앞에 붙이고, `monthly_usages`는 Redis 값이 사라졌을 때 다시 채우는 원본으로 쓴다. 직원이 느끼는 시간은 대부분 AI가 답을 만드는 시간이므로, 답을 나오는 대로 보여주는 스트리밍이 체감 속도에는 더 중요하다.

## 정할 것

### 예산 담당이 정할 것

- [ ] **결정(12월 27일): 기본 한도는 AX 관리자만 바꾼다.** 개인 한도가 없는 팀장이 기본 한도를 올려 본인 한도까지 올리는 것을 막는다. 팀 명세 A2-3에는 아직 팀장도 가능하다고 적혀 있어 문구를 고쳐야 한다.
- [ ] **개인 한도의 합에 기본 한도를 쓰는 직원도 넣을지.** 직접 정한 개인 한도만 더하는 것을 제안한다. 모두 넣으면 직원이 늘 때마다 합이 넘칠 수 있고, 조직 한도는 게이트웨이가 따로 막는다.
- [x] **결정(12월 27일): 상위 조직에 한도가 없으면 그 위로 올라가 한도가 있는 가장 가까운 조직과 비교한다.**

### 팀원에게 확인할 것

- [ ] **조직·사용자 담당:** 조직 표 이름이 `organizations`이고 상위 조직 칸이 `parent_id`인지, 사용자 소속 칸이 `users.organization_id`인지. #82에는 조직 표가 없고 `projects.department`만 있다.
- [ ] **조직·사용자 담당:** 인사이동(A3-9) 때 개인 한도 지우기를 예산 쪽 함수로 부르는 것이 괜찮은지.
- [ ] **게이트웨이·요청 기록 담당:** 요청 기록에 사용자 번호, 요청 당시 조직 번호, 원화 금액이 있는지. #82의 `request_logs`에는 사번(`employee_id`)과 `cost_usd`만 있다.
- [ ] **게이트웨이·요청 기록 담당:** `budget_periods` 대신 `budgets`와 월별 합계표(monthly\_usages)로 한도를 확인하고, 요청 기록을 저장할 때 합계표에 함께 더해 줄 수 있는지.
- [ ] **작업 기록 담당:** 작업 기록 남기기 함수의 이름과 넘길 값.
- [ ] **모두:** 통화는 원, 오류 모양은 `error.code`와 `message`로 맞출지.

### 이번 설계에 없는 것

연 예산(A2-1)은 "나중" 순서라 연 예산 초과 경고도 뺐다. "이번 달만" 증액(A2-5)은 `budgets`에 넣지 않고 승인된 신청 금액을 한도에 더하는 방식을 제안하며, 신청 표를 설계할 때 정한다.

## 구현 상태와 켜 보는 법

API 6개와 표 2개를 만들었다. 다른 담당의 작업이 필요한 것은 임시로 채웠다.

| 아직 없는 것 | 지금은 | 바꿀 곳 |
| --- | --- | --- |
| 로그인 | `X-User-Id` 헤더의 번호를 그대로 믿는다. `FAKE_LOGIN=1`인 노트북과 CI에서만 켜진다 | `console-api/app/budget_temp.py` |
| 조직·사용자 표 | 임시 표와 가짜 직원 | `db/dev/temp_organizations_users.sql` |
| 쓴 금액 | 가짜 금액 | `db/dev/temp_usages.sql` |
| 작업 기록 | 남기지 않는다. 누가 언제 정했는지는 `budgets`에 남는다 | `console-api/app/budgets_api.py` |

처음 한 번 표와 가짜 자료를 넣는다. 저장소 폴더에서 순서대로 실행한다.

```
docker compose up -d --build --wait
docker compose exec db psql -U prism -d prism -f /db/dev/temp_organizations_users.sql
docker compose exec db psql -U prism -d prism -f /db/migrations/create_budgets.sql
docker compose exec db psql -U prism -d prism -f /db/migrations/create_monthly_usages.sql
docker compose exec db psql -U prism -d prism -f /db/dev/temp_usages.sql
```

http://localhost:8001/docs 에서 API를 눌러 볼 수 있다. `x-user-id`에 1(AX 관리자), 2(개발팀장), 7(직원)을 넣는다.

시험은 DB를 켠 뒤 `console-api` 폴더에서 `python -m pip install -r requirements-dev.txt`, `python -m pytest`로 돌린다.

### 예산 배분 화면

`console-web` 폴더에서 `npm install`, `npm run dev`를 실행하고 http://localhost:5173 을 연다. Node.js가 있어야 하고, 콘솔 API가 켜져 있어야 한다. 로그인이 아직 없어서 왼쪽 아래 "임시 로그인"에서 관리자나 팀장을 고른다(`console-web/src/tempLogin.ts`). 화면 배치는 팀 명세에 없어 단순하게 잡은 첫 안이다.
