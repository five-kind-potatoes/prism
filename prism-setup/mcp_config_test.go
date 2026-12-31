package main

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestApplyAndDisconnectClaudeMCPConfig(t *testing.T) {
	home := t.TempDir()
	// 사용자가 이미 쓰던 다른 MCP 서버와 설정을 미리 넣어 둔다
	initial := `{"theme":"dark","mcpServers":{"custom":{"type":"http","url":"https://other.example/mcp"}}}`
	if err := os.WriteFile(claudeUserConfigPath(home), []byte(initial), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := ApplyClaudeMCPConfig(home, "https://api.prism-gateway.site/", "prism-key-123"); err != nil {
		t.Fatalf("ApplyClaudeMCPConfig 실패: %v", err)
	}
	raw, err := os.ReadFile(claudeUserConfigPath(home))
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	servers := doc["mcpServers"].(map[string]any)
	if _, ok := servers["custom"]; !ok {
		t.Fatal("기존 custom MCP 서버가 사라짐")
	}
	prism := servers["prism"].(map[string]any)
	if prism["url"] != "https://api.prism-gateway.site/mcp" || prism["type"] != "http" {
		t.Fatalf("prism MCP 설정 이상: %+v", prism)
	}

	if err := DisconnectClaudeMCPConfig(home); err != nil {
		t.Fatalf("DisconnectClaudeMCPConfig 실패: %v", err)
	}
	raw, _ = os.ReadFile(claudeUserConfigPath(home))
	if strings.Contains(string(raw), `"prism"`) || !strings.Contains(string(raw), `"custom"`) {
		t.Fatalf("연결 해제 후 상태 이상: %s", raw)
	}
}

func TestApplyAndDisconnectCodexMCPConfig(t *testing.T) {
	home := t.TempDir()
	if err := ApplyCodexMCPConfig(home, "https://api.prism-gateway.site", "prism-key-123"); err != nil {
		t.Fatalf("ApplyCodexMCPConfig 실패: %v", err)
	}
	raw, err := os.ReadFile(codexConfigPath(home))
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	if !strings.Contains(text, "[mcp_servers.prism]") || !strings.Contains(text, "https://api.prism-gateway.site/mcp") {
		t.Fatalf("Codex MCP 설정 이상: %s", text)
	}

	if err := DisconnectCodexMCPConfig(home); err != nil {
		t.Fatalf("DisconnectCodexMCPConfig 실패: %v", err)
	}
	if _, err := os.Stat(codexConfigPath(home)); !os.IsNotExist(err) {
		t.Fatalf("빈 config.toml은 삭제되어야 함")
	}
}
