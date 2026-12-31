# Prism

**회사의 모든 AI 요청을 한곳으로 모아 비용, 보안, 장애, 답변 품질을 관리하는 LLM Gateway입니다.**

지금은 개발 초기 단계로, Prism 키로 질문을 보내 답변을 받고 비용을 기록하며, 별칭 설정만으로 OpenAI와 Claude 모델을 바꾸고, 개인정보 번호를 차단하거나 가려서 보내고, 팀별 예산과 호출 한도를 지키고, 공급사나 서버 하나가 고장 나도 답하는 기능까지 구현되어 있습니다.

## 구성

| 폴더 | 역할 | 기술 |
|---|---|---|
| `gateway-api` | AI 요청 처리 | Go |
| `console-api` | 설정 관리와 분석 | Python, FastAPI |
| `console-web` | 관리자 콘솔 화면 | React, nginx |
| `client-app` | 직원이 쓰는 챗봇 화면 | React, Node.js |
| `db` | DB 테이블 변경 관리 | SQL, goose |
| `fake-llm` | 비용 없이 시험하는 가짜 LLM | Go |
| `fake-company` | 회사 로그인(SSO)을 연습하는 가짜 회사 홈페이지 | Go |
| `practice-keycloak` | LDAP만 있는 회사를 연결하는 연습용 Keycloak 설정 | 설정 파일 |
| `e2e` | 전체 흐름 점검 | Python |
| `docs` | 기획과 설계 문서 | Markdown |

데이터는 PostgreSQL과 Redis에 저장합니다.

## 로컬에서 실행하기

Docker가 필요합니다. 저장소 최상위 폴더에서 실행하세요.

```bash
docker compose up -d --build
```

DB 테이블은 자동으로 만들어집니다. 5432 포트를 이미 쓰고 있다면 저장소 최상위에 `.env` 파일을 만들고 `DB_PORT=5433`을 적은 뒤 다시 실행하세요.

서버가 켜지면 연결을 확인합니다. 모두 `{"status":"ok"}`가 나오면 정상입니다.

```bash
curl http://localhost:8001/health/db      # 콘솔 API → PostgreSQL
curl http://localhost:8002/health/db      # Gateway API → PostgreSQL
curl http://localhost:8002/health/redis   # Gateway API → Redis
```

| 서버 | 주소 |
|---|---|
| 콘솔 API | http://localhost:8001 (API 문서: http://localhost:8001/docs) |
| Gateway API (두 대의 입구) | http://localhost:8002 (모델 상태: http://localhost:8002/health/models) |
| 관리자 콘솔 화면 | http://localhost:3001 |
| 챗봇 화면 (아래의 테스트용 키를 먼저 넣기) | http://localhost:3000 |
| 가짜 회사 홈페이지 | http://company.localhost:3002 |
| 가짜 LLM이 받은 요청 보기 | http://localhost:8003/received |

### 테스트용 키 만들기

시연용 회사 "정글컴퍼니"의 팀 5개와 서비스별 Prism 키를 DB에 넣습니다. 터미널에서는 범용 채팅의 키(`prism-local-general`)를 씁니다. 로컬에서만 사용하세요.

```bash
docker compose exec -T db psql -U prism -d prism < db/dev-seed.sql
```

같은 파일이 로그인 계정도 넣습니다. 콘솔과 챗봇이 같은 계정을 쓰고, 비밀번호는 모두 `prism-local`입니다. 원래 직원은 회사 계정(SSO)으로만 로그인하지만, 연습할 때 바로 들어가 보도록 직원 비밀번호를 켜 둡니다.

| 사번 | 직원 | 콘솔에서 할 수 있는 일 |
|---|---|---|
| `emp-001` | 관리자 (전체 관리자) | 모두. 권한과 계정도 여기서 관리 |
| `emp-014` | 김지훈 (IT·총무팀 팀장, 예산 관리자) | 자기 팀의 예산과 통계 보기, 서비스와 직원 한도 바꾸기 |
| `emp-022` | 이서연 (IT·총무팀 팀원) | 없음. 챗봇과 콘솔의 내 페이지만 사용 |
| `emp-027` | 박민재 (마케팅팀 팀원) | 없음. 챗봇과 콘솔의 내 페이지만 사용 |

**전에 받아 둔 저장소를 업데이트했다면 위 명령을 다시 실행하세요.** 계정이 없으면 로그인할 수 없습니다.

직접 발급하려면 콘솔(http://localhost:3001)에 `emp-001`로 로그인해, **조직관리**에서 팀을 등록하고 **Prism 키 관리**에서 키를 발급하세요.

API를 직접 부르려면 http://localhost:8001/docs 에서 **Authorize**를 누르고 로컬용 관리자 토큰 `local-admin-token`을 넣으세요.

### 회사 로그인(SSO) 연습하기

회사 홈페이지에 로그인한 직원이 링크만 눌러 챗봇으로 들어오는 기능입니다. 가짜 회사 홈페이지로 연습합니다.

1. 아래 "질문 보내기"의 1번처럼 `.env`에 `PROVIDER_KEY_SECRET`을 넣습니다. 회사 로그인의 비밀 값도 이 키로 암호화합니다.
2. 콘솔에 `emp-001`로 로그인해 **보안 > 로그인 관리**에 아래 값을 넣고 저장합니다.

   | 칸 | 값 |
   |---|---|
   | 로그인 서버 주소 | `http://company.localhost:3002` |
   | 클라이언트 ID | `prism` |
   | 클라이언트 시크릿 | `practice-secret` |
   | 직원 확인 기준 | 사번 또는 사내 아이디 (항목 이름 `employee_no`) |

3. **연결 시험**을 누르고 회사 로그인 화면에서 `emp-027`, 비밀번호 `company-local`을 넣습니다. 통과하면 **회사 계정 (SSO)** 을 켭니다.
4. http://company.localhost:3002 에서 **사내 AI 챗봇**을 누르면 다시 로그인하지 않고 챗봇이 열립니다.
5. **직원 아이디와 비밀번호**를 끄면 직원은 회사 계정으로만 로그인합니다. 이때 직원의 비밀번호는 지워지고 되돌릴 수 없습니다. 전체 관리자 `emp-001`은 계속 비밀번호로 들어옵니다.

### LDAP만 있는 회사 연결 연습하기

프리즘은 OIDC 방식의 로그인 서버와 바로 연결됩니다. 사내 계정 서버(LDAP, Active Directory)만 있는 회사는 Keycloak을 사이에 두고 연결합니다. 연습용 LDAP와 Keycloak으로 해 볼 수 있습니다.

1. `docker compose --profile keycloak up -d`로 켭니다. 평소의 `docker compose up`으로는 켜지지 않습니다.
2. 콘솔의 **보안 > 로그인 관리**에 아래 값을 넣고 저장합니다. 연결은 하나만 저장되므로 쓰던 값이 있으면 먼저 적어 두세요.

   | 칸 | 값 |
   |---|---|
   | 로그인 서버 주소 | `http://keycloak.localhost:8180/realms/company` |
   | 클라이언트 ID | `prism` |
   | 클라이언트 시크릿 | `practice-secret` |
   | 직원 확인 기준 | 사번 또는 사내 아이디 (항목 이름 `preferred_username`) |

3. **연결 시험**을 누르고 Keycloak 화면에서 `emp-014`나 `emp-027`, 비밀번호 `company-local`로 로그인합니다. 비밀번호는 LDAP에 있는 것으로 확인합니다.

Keycloak 설정은 http://keycloak.localhost:8180/admin 에서 `admin`, `admin-local`로 봅니다. 이메일로 직원을 찾으려면 LDAP 설정의 **Trust Email**이 켜져 있어야 합니다. 꺼져 있으면 확인되지 않은 이메일로 보고 프리즘이 거절합니다.

### 질문 보내기

```bash
curl http://localhost:8002/v1/chat/completions -H "Authorization: Bearer prism-local-general" \
  -d '{"model":"prism-fake","messages":[{"role":"user","content":"안녕하세요"}]}'
```

`prism-fake`는 비용이 들지 않는 가짜 LLM입니다. 실제 LLM을 쓰려면 다음 순서로 공급사 키를 등록하고 `prism-fast`로 바꾸세요.

1. `openssl rand -base64 32`로 마스터 키를 만들어 `.env`에 `PROVIDER_KEY_SECRET=만든_값`으로 적고 `docker compose up -d`를 실행합니다.
2. 콘솔의 **AI 모델관리**에서 OpenAI나 Anthropic의 키를 등록합니다. 키는 마스터 키로 암호화되어 DB에 저장됩니다.

`prism-fast`는 처음에 OpenAI에 연결되어 있고, 콘솔의 **모델 별칭**에서 Claude로 옮길 수 있습니다.

### 테스트하기

```bash
python3 e2e/check.py                                                           # 전체 흐름 (서버를 켠 상태)
python3 e2e/check_outage.py                                                    # 서버 한 대와 Redis를 잠깐 꺼 보기
docker compose run --rm gateway-test                                           # gateway-api
docker compose run --rm --build console-test                                   # console-api
(cd client-app && npm ci && npm test && npm run build)                         # client-app
```

### DB 테이블 바꾸기

`db/migrations`에 다음 번호의 SQL 파일을 추가하고 `docker compose up -d --build`를 실행합니다. `dev`에 합친 파일은 고치지 말고 새 파일을 추가하세요.

### 종료하기

문제가 있으면 `docker compose logs`로 로그를 보고, 끝나면 `docker compose down`으로 종료합니다.

## 문서

- [핵심 기능 정리](<docs/Prism 핵심 기능 정리.md>): 무엇을 만드는지
- [전체 흐름](<docs/Prism 전체 흐름.md>): 지금 어떻게 동작하는지, 어디까지 만들었는지
- [MVP 개발 계획](<docs/steps/00-Prism MVP 개발 계획.md>): 1~5단계에서 무엇을 만들었는지. 단계 문서는 [docs/steps](docs/steps/)
- [MVP 이후 개발 계획](<docs/steps-after-mvp/00-Prism MVP 이후 개발 계획.md>): 6단계부터 무엇을 만들지. 단계 문서는 [docs/steps-after-mvp](docs/steps-after-mvp/)
- [관리 화면과 챗봇 화면](<docs/steps-after-mvp/관리-화면.md>): 화면마다 할 수 있는 일과 확인 방법
- [기술 스택](<docs/Prism 기술 스택.md>): 어떤 기술을 왜 쓰는지
- [인프라 설계](<docs/Prism 인프라 설계.md>): 어디에서 어떻게 실행하는지
- [DB 구조](<docs/Prism DB 구조.md>): 어떤 테이블에 무엇을 저장하는지 (ERD)
- [MVP 피드백 정리](<docs/steps/mvp 피드백 정리.md>): 팀 피드백을 반영 추천, MVP 이후, 이미 된 것으로 분류
- [1단계 진행 문서](<docs/steps/01-기본-요청-경로.md>): 기본 요청 경로의 설명과 확인 방법
- [2단계 진행 문서](<docs/steps/02-모델-통합.md>): 모델 통합의 설명과 확인 방법
- [3단계 진행 문서](<docs/steps/03-보안.md>): 보안의 설명과 확인 방법
- [4단계 진행 문서](<docs/steps/04-운영-안정성.md>): 운영 안정성의 설명과 확인 방법
- [5단계 진행 문서](<docs/steps/05-mvp-피드백-반영.md>): 피드백을 어떤 순서로 어떻게 반영하는지

## 브랜치와 PR 규칙

- `dev`에서 브랜치를 만들고 `dev`로 PR을 올립니다. 이후 `dev` → `deploy` → `main` 순서로 합칩니다.
- 브랜치 이름: `종류/작업-내용` (예: `feat/key-auth`)
- PR 제목: `종류: 내용` (예: `feat: Prism 키 인증 추가`)
- 종류: `feat`, `fix`, `docs`, `refactor`, `chore`
