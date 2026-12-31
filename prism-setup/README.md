# prism-setup

회사 PC에서 개발자가 **단 한 번 실행**해서 Claude Code(`~/.claude/settings.json`)와 OpenAI Codex CLI(`~/.codex/config.toml`)를 사내 Prism 게이트웨이에 연결하는 단일 실행파일 도구입니다. 직원이 회사 계정으로 로그인하면 Prism 키 없이 씁니다.

## 기능
- **더블클릭 원클릭 UI**: 실행 시 로컬 브라우저(`127.0.0.1`)에 설정 화면이 열리며, 회사 계정 로그인, 연결, 원복을 처리합니다. 로그인을 켜지 않은 팀은 "Prism 키로 연결"에 키를 넣습니다.
- **기존 설정 자동 백업**: 기존 파일은 `.prism.bak`으로 백업되고, `연결 해제(원복)`으로 되돌릴 수 있습니다.
- **무인 CLI / MDM 배포 지원**:
  ```powershell
  # 무인 적용
  .\prism-setup.exe --gateway http://localhost:8002 --key prism-... --apply

  # 현재 상태 확인
  .\prism-setup.exe --status

  # 연결 해제 (원복)
  .\prism-setup.exe --disconnect
  ```

## 로그인으로 연결하면

1. 브라우저에서 콘솔이 열립니다. 직원이 로그인하고 **연결**을 누르면 이 프로그램으로 돌아옵니다.
2. 프로그램을 정해진 곳에 복사합니다. 내려받은 파일은 지워도 됩니다.
3. Claude Code와 Codex가 약 5분마다 `prism-setup token claude_code`(또는 `codex`)를 실행해 1시간짜리 토큰을 받습니다. 토큰은 PC에 저장하지 않습니다.

| | Windows | macOS, Linux |
|---|---|---|
| 프로그램과 로그인을 두는 곳 | `%USERPROFILE%\AppData\Local\Prism` | `~/.prism` |
| 로그인을 지키는 방법 | Windows 계정으로 암호화(DPAPI) | 본인만 읽을 수 있는 파일(0600) |

- 로그인은 30일 동안 유지됩니다. 끝나면 Claude Code와 Codex에 다시 로그인하라는 안내가 나옵니다.
- **연결 해제 (원복)** 을 누르면 로그아웃하고 원래 설정으로 되돌립니다.
- 서버 API는 [A-비용-조직.md](../docs/steps-after-mvp/A-비용-조직.md#개발-도구-로그인)에 있습니다.

## 빌드 방법
```bash
# Windows (.exe)
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -ldflags "-s -w -X main.defaultGateway=http://localhost:8002 -X main.defaultConsole=http://localhost:3001" -o prism-setup.exe .

# macOS (Apple Silicon)
GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -ldflags "-s -w -X main.defaultGateway=http://localhost:8002 -X main.defaultConsole=http://localhost:3001" -o prism-setup-mac .
```
