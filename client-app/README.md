# Prism Client App (웹 & 데스크톱 클라이언트 챗봇)

시연용 가상 회사 **정글컴퍼니**의 사내 AI 서비스입니다. 직원이 쓰는 화면이라 Prism이라는 이름은 보이지 않습니다. 회사 이름은 `src/lib/brand.ts`에 있습니다.

사내 개발자와 사내 직원이 끝단 사용자 입장에서 Prism LLM Gateway를 통해 AI를 사용하는 클라이언트 챗봇입니다.  
하나의 React + TypeScript + Vite 코드베이스로 **웹 앱**과 **Electron 데스크톱 앱**을 모두 지원합니다.

## 주요 기능

- **Zero-Config 끝단 사용자 경험**: 사용자는 Gateway 주소·API 키·모델 별칭을 설정할 필요 없이 열자마자 바로 채팅합니다. `PRISM_API_KEY`·`GATEWAY_URL`·`PRISM_MODEL_ALIAS`는 서버/Electron 환경 변수로 관리자가 1회 주입합니다.
- **Claude Code Desktop / ChatGPT 스타일 워크스페이스**: 라이트·다크 테마, `프로젝트` 폴더 트리(공통 지침·참고 파일·세션 묶음), `최근 대화`, 마크다운·코드 하이라이팅·원클릭 코드 복사, 단축키(`Ctrl+N` 새 대화)
- **사내 개발자 · 사내 직원 모드 전환 (우측 상단)**:
  - **개발자 모드**: 로컬 프로젝트 폴더 열기(웹 File System Access API / 데스크톱 네이티브 다이얼로그), **GitHub 자동 연동(로컬 `gh` CLI 자동 감지 + GitHub OAuth 2.0 로그인)**, 입력창 내 프로젝트 파일 검색·첨부, 참고 파일 업로드
  - **직원 모드**: 깔끔한 사내 업무 채팅 + 프로젝트 + 참고 자료 첨부
- **Prism Gateway 4대 MVP 정책 UX**:
  - 관리자가 콘솔에서 모델을 교체해도 사용자는 별도 변경 없이 동일하게 답변 수신
  - 주민·카드번호 차단(`400 personal_info_blocked`) 시 전용 보안 안내 카드 표시 및 **다음 대화 히스토리에서 자동 제외**
  - 팀 예산 소진(`402 budget_exceeded`), 분당 한도 초과(`429 rate_limited` + `Retry-After` 카운트다운), 키 권한 제한(`403 model_not_allowed`)
  - 스트리밍 도중 공급사 장애 시 `prism.restart: true` 기반 재시작 신호 수신 및 대체 모델 자동 이어받기

## GitHub 자동 연동 설정

1. **로컬 개발 / Electron 데스크톱 앱**: PC에 `gh auth login`이 되어 있으면 **별도 설정 없이 자동으로 계정과 내 저장소 목록(비공개·조직 포함)을 불러옵니다.**
2. **웹 배포 환경 (GitHub OAuth 2.0)**: GitHub Settings → Developer settings → OAuth Apps에서 앱을 만들고 `.env`에 아래 값을 설정하면 **"GitHub으로 로그인"** 버튼이 활성화됩니다.
   - `GITHUB_CLIENT_ID`
   - `GITHUB_CLIENT_SECRET`
   - `GITHUB_REDIRECT_URI` (예: `http://localhost:3000/api/github/oauth/callback`)

## 실행 방법

### 1. Docker Compose로 전체 스택과 함께 실행 (웹)

저장소 최상위에서 실행합니다.

```bash
docker compose up -d --build
docker compose exec -T db psql -U prism -d prism < db/dev-seed.sql
```

브라우저에서 http://localhost:3000 으로 접속하면 바로 질문할 수 있습니다. Prism 키는 서버가 붙여서 보냅니다.

범용 채팅과 부서 챗봇은 **서로 다른 팀의 Prism 키**를 씁니다. 그래서 콘솔에서 챗봇별 비용이 나뉘고, 한 팀의 예산이 끝나도 다른 챗봇은 답합니다. 키를 바꾸려면 `.env.example`의 환경 변수를 쓰고, 챗봇을 추가하면 `server/serviceKeys.cjs`와 `db/dev-seed.sql`에도 추가합니다. 챗봇이 "인증" 오류를 보이면 위의 테스트용 데이터를 다시 넣으세요.

처음 열면 **시연용 로그인** 화면이 나옵니다. 아래 사번으로 들어가고, 왼쪽 아래에서 로그아웃합니다. 직원마다 다른 ID가 요청 기록에 남고, 대화도 따로 저장됩니다. 사번만 확인하고 비밀번호는 묻지 않으므로, 회사 로그인을 대신할 수 없습니다.

| 사번 | 직원 |
|---|---|
| `emp-014` | 김개발 (개발팀) |
| `emp-022` | 이개발 (개발팀) |
| `emp-027` | 박마케팅 (마케팅팀) |

### 2. 로컬 개발 서버 실행 (웹)

```bash
cd client-app
npm install
npm run dev
```

http://127.0.0.1:5173 에서 실행되며 `/v1/*`와 `/health/*` 요청은 `http://127.0.0.1:8002`(Gateway)로 자동 프록시됩니다.

### 3. 데스크톱 앱 실행 (Electron)

```bash
# 1) 프론트엔드 빌드
cd client-app
npm install
npm run build

# 2) 데스크톱 앱 실행
cd desktop
npm install
npm start
```

개발 모드로 Vite 핫 리로드와 함께 띄우려면 `client-app`에서 `npm run dev`를 켠 상태에서 `client-app/desktop`에서 `npm run dev`를 실행합니다.  
설치 파일 패키징은 `client-app/desktop`에서 `npm run build`를 실행합니다.

## 테스트

```bash
cd client-app
npm test
npm run build
```
