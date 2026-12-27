# Prism 고성능 업무 신청 DB·API 설계 초안

2026년 12월 27일 · 팀 검토 전 초안

직원이 "이 업무에는 더 좋은 모델이 필요하다"고 낸 신청을 승인하거나 반려한다(A3-12). 신청과 결재 단계 표는 증액 신청과 함께 쓴다. 누가 처리하는지, 이미 처리된 신청과 오류 모양도 [budget-requests.md](budget-requests.md)와 같다. 직원이 신청하고 취소하는 기능(C3-3, C3-8)은 여기 없고, 지금은 가짜 신청으로 확인한다.

## DB 표

| 표 | 담는 것 |
| --- | --- |
| `work_types` | 직원이 고르는 분야와 세부 업무. 팀 명세의 "업무 목록" 19개를 넣어 둔다 |
| `high_tier_requests` | 업무, "기타"일 때 쓴 설명, 직원이 원한 마지막 날, 승인한 마지막 날 |
| `approval_requests`, `approval_steps` | 증액 신청과 함께 쓴다. `request_type`이 `high_tier`다 |

- 승인하면 `high_tier_requests.ends_on`에 끝나는 날이 들어간다. 그날까지 고성능 모델이 답한다.
- 기간이 지나면 따로 바꾸는 값이 없다. 상태는 `approved` 그대로고, `ends_on`이 오늘보다 앞이면 끝난 것이다.
- 같은 직원이 같은 업무로 승인받은 기간이 남아 있으면 연장 신청으로 본다. "기타"는 설명까지 같아야 같은 업무다.
- 연장을 승인해도 앞 신청은 고치지 않는다. 게이트웨이는 같은 업무의 승인 가운데 가장 늦은 `ends_on`을 본다.

게이트웨이가 질문을 받았을 때 볼 조건:

```sql
SELECT EXISTS (
  SELECT 1 FROM high_tier_requests h JOIN approval_requests r ON r.id = h.approval_request_id
  WHERE r.user_id = $1 AND r.status = 'approved' AND h.work_type_id = $2 AND h.custom_work IS NULL
    AND h.ends_on >= (now() AT TIME ZONE 'Asia/Seoul')::date
);
```

"기타"는 설명만 보고 어떤 질문이 그 업무인지 정하는 방법이 아직 없어 이 조건에서 뺐다. 넣으면 신청하지 않은 기타 업무까지 고성능 모델이 답한다.

## 승인 규칙

- 승인하는 사람이 끝나는 날을 정한다. 직원이 원한 날보다 이르거나 늦어도 된다.
- 끝나는 날은 오늘부터 1년 안이고, 연장이면 지금 끝나는 날보다 뒤여야 한다. 1년은 날짜를 잘못 넣는 것을 막으려고 정한 값이다.
- 월 한도는 늘지 않는다.
- 켜진 고성능 모델이 하나도 없으면 승인할 수 없다. 반려는 할 수 있다.

## 예상 추가 비용

지난 석 달 동안 이 업무에 쓴 토큰을 고성능 모델 가격으로 다시 계산해서 실제로 쓴 금액을 뺀다. 쓴 기록이 있는 달의 평균이고, 이번 달은 아직 끝나지 않아 세지 않는다. 고성능 모델이 여럿이면 가장 비싼 것으로 계산한다. 실제보다 적게 보이는 것보다 낫기 때문이다.

화면은 평소 한 달에 쓴 금액에 이 비용을 더해 월 한도와 비교하고, 한도를 넘을 것 같으면 알려 준다.

## API 3개

| API | 하는 일 | AX 관리자 | 팀장 |
| --- | --- | --- | --- |
| `GET /api/admin/high-tier-requests?status=pending&organization_id=2` | 목록 | 전사 | 자기 팀 |
| `POST /api/admin/high-tier-requests/{id}/approve` | 승인 | 본인이 처리할 신청 | 본인이 처리할 신청 |
| `POST /api/admin/high-tier-requests/{id}/reject` | 반려 | 본인이 처리할 신청 | 본인이 처리할 신청 |

```json
{ "ends_on": "2027-01-31", "comment": "" }
```

```json
{ "reason": "어떤 답이 부족했는지 적어서 다시 신청해 주세요." }
```

응답에서 이름만으로 알기 어려운 것:

- `requested_ends_on`, `ends_on`: 직원이 원한 날과 승인한 날.
- `previous_ends_on`: 연장 신청이면 앞서 승인받은 기간이 끝나는 날. 새 신청이면 null이다.
- `extra_cost_krw`: 한 달 예상 추가 비용. 이 업무를 쓴 기록이나 켜진 고성능 모델이 없으면 null이다. "기타"도 여러 업무가 섞여 있어 null이다. 연장이면 평소 금액에 이미 고성능 모델 비용이 들어 있어 실제로 드는 추가 비용보다 작게 나온다.
- `is_high_tier_on`: 켜진 고성능 모델이 있는지.

증액 신청에 없는 오류는 하나다: 409 `no_high_tier_model`(켜진 고성능 모델이 없음).

## 임시로 만든 것

| 임시 | 진짜가 들어오면 |
| --- | --- |
| `models`, `work_usages` 표와 가짜 자료 (`db/dev/temp_models_work_usages.sql`) | 파일을 지우고 `console-api/app/high_tier_temp.py`의 두 함수만 바꾼다 |
| 가짜 신청 (`db/dev/temp_high_tier_requests.sql`) | 신청하는 화면(C3-3)이 생기면 지운다 |

## 팀원에게 확인할 것

- [ ] **게이트웨이 담당:** 질문이 어떤 업무인지 `work_types`로 나눌 수 있는지. "기타"는 설명만 있어서 어떻게 알아볼지.
- [ ] **게이트웨이 담당:** 업무마다 쓴 토큰과 금액을 달별로 볼 수 있는지. 없으면 예상 추가 비용을 보여줄 수 없다.
- [ ] **AI 모델 담당:** 모델 표에서 등급(기본, 고성능), 켜짐, 가격을 어떻게 읽는지.
- [ ] **모두:** 직원이 신청하는 화면과 API(C3-3)를 누가 만드는지. 같은 업무로 대기 중인 신청이 있는지는 그때 확인해야 한다.
- [ ] **모두:** 승인하는 사람이 직원이 원한 날보다 늦은 날도 고를 수 있는지, 가장 긴 기간을 1년으로 둘지.
- [ ] **사용자관리 담당:** 이 화면을 사용자관리 안에서 사용자 목록과 어떻게 나눠 보여줄지. 지금은 이 신청만 보인다.
- [ ] **알림 담당:** 승인과 반려를 한 뒤 부를 함수. 지금은 알림을 보내지 않는다.

## 켜 보는 법

[budget-requests.md](budget-requests.md)의 순서대로 켠 뒤 세 파일을 더 넣는다.

```
docker compose exec db psql -U prism -d prism -f /db/migrations/create_high_tier_requests.sql
docker compose exec db psql -U prism -d prism -f /db/dev/temp_models_work_usages.sql
docker compose exec db psql -U prism -d prism -f /db/dev/temp_high_tier_requests.sql
```

화면은 조직 > 사용자관리다. 왼쪽 아래 "임시 로그인"에서 팀장을 고르면 승인하거나 반려할 수 있다.
