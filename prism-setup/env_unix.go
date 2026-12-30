//go:build !windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	rcBegin = "# >>> prism-setup >>>"
	rcEnd   = "# <<< prism-setup <<<"
)

func shellRCFiles() []string {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	return []string{
		filepath.Join(home, ".zshrc"),
		filepath.Join(home, ".bashrc"),
	}
}

func clearUserEnv(name string) error {
	_ = os.Unsetenv(name)
	for _, rc := range shellRCFiles() {
		raw, err := os.ReadFile(rc)
		if err != nil {
			continue
		}
		cleaned := stripMarkedBlock(string(raw))
		_ = os.WriteFile(rc, []byte(cleaned), 0o600)
	}
	return nil
}

func stripMarkedBlock(text string) string {
	start := strings.Index(text, rcBegin)
	if start < 0 {
		return text
	}
	end := strings.Index(text[start:], rcEnd)
	if end < 0 {
		return text
	}
	after := start + end + len(rcEnd)
	if after < len(text) && text[after] == '\n' {
		after++
	}
	return text[:start] + text[after:]
}

func openBrowser(url string) {
	if runtime.GOOS == "darwin" {
		_ = exec.Command("open", url).Start()
		return
	}
	_ = exec.Command("xdg-open", url).Start()
}
