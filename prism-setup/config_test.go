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
	orig := `{"theme":"dark","env":{"CUSTOM_FLAG":"keep-me"}}`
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

	// 연결 해제 시 기존 설정은 유지하고 Prism 항목만 제거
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
	if doc2["theme"] != "dark" || env2["CUSTOM_FLAG"] != "keep-me" {
		t.Errorf("연결 해제 시 기존 설정이 손상됨: %v", doc2)
	}
	if _, exists := env2["ANTHROPIC_BASE_URL"]; exists {
		t.Errorf("ANTHROPIC_BASE_URL이 제거되지 않음: %v", env2)
	}
}

func TestCodexConfigApplyAndDisconnectRestoresBackup(t *testing.T) {
	home := t.TempDir()
	path := codexConfigPath(home)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	orig := "model = \"o3\"\n"
	if err := os.WriteFile(path, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := ApplyCodexConfig(home, "http://localhost:8002", "prism-test-key", "prism-codex"); err != nil {
		t.Fatalf("ApplyCodexConfig 실패: %v", err)
	}
	st := InspectStatus(home)
	if !st.CodexConnected || st.CodexGateway != "http://localhost:8002/v1" || st.CodexModel != "prism-codex" {
		t.Fatalf("Codex InspectStatus 불일치: %+v", st)
	}
	written, _ := os.ReadFile(path)
	if !strings.Contains(string(written), `http_headers = { "Authorization" = "Bearer prism-test-key" }`) {
		t.Fatalf("Codex http_headers 누락: %s", written)
	}

	if err := DisconnectCodexConfig(home); err != nil {
		t.Fatalf("DisconnectCodexConfig 실패: %v", err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != orig {
		t.Errorf("백업 복원 불일치: got=%q want=%q", string(got), orig)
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
