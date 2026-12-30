//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
)

// setUserEnv는 이전 버전 호환용으로 남겨 둔다. 현재 Codex는 http_headers를 사용해 환경변수 재시작이 필요 없다.
func clearUserEnv(name string) error {
	_ = os.Unsetenv(name)
	script := fmt.Sprintf(`[Environment]::SetEnvironmentVariable('%s', $null, 'User')`, name)
	cmd := exec.Command("powershell", "-NoProfile", "-NonInteractive", "-Command", script)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("Windows 환경변수(%s) 제거 실패: %v (%s)", name, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func openBrowser(url string) {
	_ = exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
}
