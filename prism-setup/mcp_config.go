package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const prismMCPServerName = "prism"

func claudeUserConfigPath(home string) string {
	return filepath.Join(home, ".claude.json")
}

// ApplyClaudeMCPConfig는 ~/.claude.json의 기존 설정과 다른 MCP 서버는 보존하면서
// mcpServers.prism(Streamable HTTP)만 등록하거나 갱신한다.
func ApplyClaudeMCPConfig(home, gatewayURL, apiKey string) error {
	path := claudeUserConfigPath(home)
	doc := map[string]any{}
	if raw, err := os.ReadFile(path); err == nil {
		trimmed := bytes.TrimSpace(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))
		if len(trimmed) > 0 {
			if err := json.Unmarshal(trimmed, &doc); err != nil {
				return fmt.Errorf("기존 ~/.claude.json을 읽지 못했습니다: %w", err)
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	servers, _ := doc["mcpServers"].(map[string]any)
	if servers == nil {
		servers = map[string]any{}
	}
	mcpURL := normalizeGatewayURL(gatewayURL) + "/mcp"
	servers[prismMCPServerName] = map[string]any{
		"type": "http",
		"url":  mcpURL,
		"headers": map[string]any{
			"Authorization": "Bearer " + strings.TrimSpace(apiKey),
		},
	}
	doc["mcpServers"] = servers
	return writeJSONFile(path, doc)
}

// DisconnectClaudeMCPConfig는 ~/.claude.json에서 mcpServers.prism만 제거한다.
func DisconnectClaudeMCPConfig(home string) error {
	path := claudeUserConfigPath(home)
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	trimmed := bytes.TrimSpace(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))
	if len(trimmed) == 0 {
		return nil
	}
	var doc map[string]any
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return err
	}
	servers, ok := doc["mcpServers"].(map[string]any)
	if !ok {
		return nil
	}
	if _, exists := servers[prismMCPServerName]; !exists {
		return nil
	}
	delete(servers, prismMCPServerName)
	if len(servers) == 0 {
		delete(doc, "mcpServers")
	} else {
		doc["mcpServers"] = servers
	}
	return writeJSONFile(path, doc)
}

// ApplyCodexMCPConfig는 ~/.codex/config.toml에 [mcp_servers.prism] 섹션을 추가하거나 갱신한다.
func ApplyCodexMCPConfig(home, gatewayURL, apiKey string) error {
	path := codexConfigPath(home)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	var existing string
	if raw, err := os.ReadFile(path); err == nil {
		existing = string(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	doc := parseTOML(existing)
	mcpURL := normalizeGatewayURL(gatewayURL) + "/mcp"
	doc.setSection("mcp_servers.prism", []string{
		"[mcp_servers.prism]",
		fmt.Sprintf("url = %q", mcpURL),
		fmt.Sprintf("http_headers = { Authorization = %q }", "Bearer "+strings.TrimSpace(apiKey)),
	})
	return os.WriteFile(path, []byte(doc.render()), 0o600)
}

// DisconnectCodexMCPConfig는 ~/.codex/config.toml에서 [mcp_servers.prism]만 제거한다.
func DisconnectCodexMCPConfig(home string) error {
	path := codexConfigPath(home)
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	doc := parseTOML(string(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})))
	doc.removeSection("mcp_servers.prism")
	rendered := doc.render()
	if rendered == "" {
		return os.Remove(path)
	}
	return os.WriteFile(path, []byte(rendered), 0o600)
}
