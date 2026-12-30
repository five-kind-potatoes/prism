# prism-setup

회사 PC에서 개발자가 **단 한 번 실행**해서 Claude Code(`~/.claude/settings.json`)와 OpenAI Codex CLI(`~/.codex/config.toml`)를 사내 Prism 게이트웨이에 연결하는 단일 실행파일 도구입니다. (Codex는 `http_headers`로 인증하므로 환경변수 재시작이 필요 없습니다.)

## 기능
- **더블클릭 원클릭 UI**: 실행 시 로컬 브라우저(`127.0.0.1`)에 설정 화면이 열리며, 개인 Prism 키 확인 · 별칭 자동 선택 · 연결 적용 · 원복을 클릭 한 번으로 처리합니다.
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

## 빌드 방법
```bash
# Windows (.exe)
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -ldflags "-s -w -X main.defaultGateway=http://localhost:8002" -o prism-setup.exe .

# macOS (Apple Silicon)
GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -ldflags "-s -w -X main.defaultGateway=http://localhost:8002" -o prism-setup-mac .
```
