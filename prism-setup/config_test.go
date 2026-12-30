package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestClaudeConfigApplyAndDisconnectPreservesExisting(t *testing.T) {
	home := t.TempDir()
	path := claudeSettingsPath(home)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	// 원래 쓰던 모델, 자체 접속 주소, 기타 env가 이미 있던 상태
	orig := `{"theme":"dark","model":"opus","env":{"CUSTOM_FLAG":"keep-me","ANTHROPIC_BASE_URL":"https://my-original.example"}}`
	if err := os.WriteFile(path, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := ApplyClaudeConfig(home, "http://localhost:8002/v1/", "prism-test-key", "prism-claude", []string{"prism-claude", "prism-claude-haiku"}); err != nil {
		t.Fatalf("ApplyClaudeConfig 실패: %v", err)
	}

	// 백업 생성 확인
	if _, err := os.Stat(path + ".prism.bak"); err != nil {
		t.Fatalf("백업 파일이 생성되지 않음: %v", err)
	}

	st := InspectStatus(home)
	if !st.ClaudeConnected || st.ClaudeGateway != "http://localhost:8002" || st.ClaudeModel != "prism-claude" {
		t.Fatalf("InspectStatus 불일치: %+v", st)
	}

	raw, _ := os.ReadFile(path)
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if doc["theme"] != "dark" {
		t.Errorf("기존 theme 설정이 손실됨: %v", doc)
	}
	envMap := doc["env"].(map[string]any)
	if envMap["CUSTOM_FLAG"] != "keep-me" || envMap["ANTHROPIC_AUTH_TOKEN"] != "prism-test-key" || envMap["CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"] != "1" {
		t.Errorf("env 병합 결과 불일치: %v", envMap)
	}
	avail, _ := doc["availableModels"].([]any)
	if len(avail) != 2 || avail[0] != "prism-claude" || avail[1] != "prism-claude-haiku" {
		t.Errorf("availableModels 불일치: %v", doc["availableModels"])
	}

	// 연결 뒤에 사용자가 새로 추가한 설정이 재연결·해제 후에도 유지되어야 한다
	doc["addedAfterConnect"] = true
	if err := writeJSONFile(path, doc); err != nil {
		t.Fatal(err)
	}
	if err := ApplyClaudeConfig(home, "http://localhost:8002", "prism-rotated-key", "prism-claude", []string{"prism-claude"}); err != nil {
		t.Fatalf("재연결 실패: %v", err)
	}

	// 연결 해제 시 원래 쓰던 model과 ANTHROPIC_BASE_URL이 정확히 복원되고, 연결 뒤 추가한 설정도 남아야 한다
	if err := DisconnectClaudeConfig(home); err != nil {
		t.Fatalf("DisconnectClaudeConfig 실패: %v", err)
	}
	st2 := InspectStatus(home)
	if st2.ClaudeConnected {
		t.Fatalf("연결 해제 후에도 connected=true: %+v", st2)
	}
	raw2, _ := os.ReadFile(path)
	var doc2 map[string]any
	_ = json.Unmarshal(raw2, &doc2)
	env2 := doc2["env"].(map[string]any)
	if doc2["theme"] != "dark" || doc2["addedAfterConnect"] != true || doc2["model"] != "opus" {
		t.Errorf("원래 모델 또는 이후 추가 설정이 손실됨: %v", doc2)
	}
	if env2["CUSTOM_FLAG"] != "keep-me" || env2["ANTHROPIC_BASE_URL"] != "https://my-original.example" {
		t.Errorf("원래 접속 주소가 복원되지 않음: %v", env2)
	}
	if _, exists := env2["ANTHROPIC_AUTH_TOKEN"]; exists {
		t.Errorf("원래 없던 ANTHROPIC_AUTH_TOKEN이 제거되지 않음: %v", env2)
	}
	if _, exists := doc2["availableModels"]; exists {
		t.Errorf("원래 없던 availableModels가 제거되지 않음: %v", doc2)
	}
}

func TestCodexConfigPreservesMCPBeforeAndAfterConnect(t *testing.T) {
	home := t.TempDir()
	path := codexConfigPath(home)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	orig := `model = "o3"
approval_policy = "on-request"

[mcp_servers.notion]
command = "npx"
args = ["-y", "@notionhq/mcp"]

[windows]
sandbox = "elevated"
`
	if err := os.WriteFile(path, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. 연결해도 기존 MCP 서버와 windows·approval_policy 설정이 그대로 남아야 한다
	if err := ApplyCodexConfig(home, "http://localhost:8002", "prism-test-key", "prism-codex"); err != nil {
		t.Fatalf("ApplyCodexConfig 실패: %v", err)
	}
	st := InspectStatus(home)
	if !st.CodexConnected || st.CodexGateway != "http://localhost:8002/v1" || st.CodexModel != "prism-codex" {
		t.Fatalf("Codex InspectStatus 불일치: %+v", st)
	}
	written, _ := os.ReadFile(path)
	s1 := string(written)
	for _, want := range []string{
		`model = "prism-codex"`,
		`model_provider = "prism"`,
		`approval_policy = "on-request"`,
		`[mcp_servers.notion]`,
		`args = ["-y", "@notionhq/mcp"]`,
		`[windows]`,
		`http_headers = { "Authorization" = "Bearer prism-test-key" }`,
	} {
		if !strings.Contains(s1, want) {
			t.Errorf("연결 후 config.toml에 %q 누락:\n%s", want, s1)
		}
	}

	// 2. 연결 뒤에 새 MCP 서버를 추가하고 다시 연결(키 교체)해도 새 MCP 서버가 사라지면 안 된다
	withNewMCP := s1 + "\n[mcp_servers.github]\ncommand = \"gh-mcp\"\n"
	if err := os.WriteFile(path, []byte(withNewMCP), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ApplyCodexConfig(home, "http://localhost:8002", "prism-rotated-key", "prism-codex"); err != nil {
		t.Fatalf("재연결 실패: %v", err)
	}
	s2Raw, _ := os.ReadFile(path)
	s2 := string(s2Raw)
	if !strings.Contains(s2, `[mcp_servers.github]`) || !strings.Contains(s2, `Bearer prism-rotated-key`) {
		t.Fatalf("재연결 시 새 MCP가 유실되거나 키가 갱신되지 않음:\n%s", s2)
	}

	// 3. 연결을 해제하면 원래 model("o3")이 복원되고, 연결 전·후의 MCP 설정이 모두 유지되어야 한다
	if err := DisconnectCodexConfig(home); err != nil {
		t.Fatalf("DisconnectCodexConfig 실패: %v", err)
	}
	gotRaw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	got := string(gotRaw)
	for _, want := range []string{
		`model = "o3"`,
		`approval_policy = "on-request"`,
		`[mcp_servers.notion]`,
		`[mcp_servers.github]`,
		`[windows]`,
	} {
		if !strings.Contains(got, want) {
			t.Errorf("해제 후 config.toml에 %q 누락:\n%s", want, got)
		}
	}
	for _, forbidden := range []string{`model_provider = "prism"`, `[model_providers.prism]`, `prism-rotated-key`} {
		if strings.Contains(got, forbidden) {
			t.Errorf("해제 후에도 Prism 설정 %q가 남음:\n%s", forbidden, got)
		}
	}
	if InspectStatus(home).CodexConnected {
		t.Error("원복 후에도 CodexConnected=true")
	}
}

func TestVerifyKeyAndFetchAliases(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer prism-ok" {
			w.WriteHeader(http.StatusUnauthorized)
			io.WriteString(w, `{"error":{"message":"Prism 키가 올바르지 않습니다"}}`)
			return
		}
		switch r.URL.Path {
		case "/v1/key":
			io.WriteString(w, `{"team":"개발팀","service":"노도현"}`)
		case "/v1/models":
			io.WriteString(w, `{"object":"list","data":[{"id":"prism-auto"},{"id":"prism-claude-sonnet"},{"id":"prism-codex-mini"}]}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	info, err := VerifyKey(context.Background(), srv.Client(), srv.URL, "prism-ok")
	if err != nil || info.Team != "개발팀" || info.Service != "노도현" {
		t.Fatalf("VerifyKey = %+v, err=%v", info, err)
	}
	if _, err := VerifyKey(context.Background(), srv.Client(), srv.URL, "wrong"); err == nil || !strings.Contains(err.Error(), "올바르지 않습니다") {
		t.Fatalf("잘못된 키 오류 예상, got=%v", err)
	}

	aliases, err := FetchAliases(context.Background(), srv.Client(), srv.URL, "prism-ok")
	if err != nil || len(aliases) != 2 {
		t.Fatalf("FetchAliases = %v, err=%v", aliases, err)
	}
	c, x := PickDefaultAliases(aliases)
	if c != "prism-claude-sonnet" || x != "prism-codex-mini" {
		t.Errorf("PickDefaultAliases = (%q, %q)", c, x)
	}
}
