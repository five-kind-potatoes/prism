package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakePrism은 콘솔(/api/auth/tools)과 게이트웨이(/v1/key)를 함께 흉내 낸다.
type fakePrism struct {
	*httptest.Server
	challenge string
	logins    map[string]bool // 살아 있는 로그인
	refuse    string          // 비어 있지 않으면 토큰을 거절하는 이유
	isKeyBad  bool
	count     int
}

func newFakePrism(t *testing.T) *fakePrism {
	f := &fakePrism{logins: map[string]bool{}}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		switch r.URL.Path {
		case "/api/auth/tools/login":
			sum := sha256.Sum256([]byte(body["verifier"]))
			if body["code"] != "good-code" || base64.RawURLEncoding.EncodeToString(sum[:]) != f.challenge {
				writeJSON(w, 400, map[string]string{"detail": "연결 시간이 지났습니다"})
				return
			}
			f.count++
			token := "login-" + string(rune('0'+f.count))
			f.logins[token] = true
			writeJSON(w, 201, map[string]string{"login_token": token, "expires_at": "2027-01-30T00:00:00Z", "name": "이서연", "team": "IT팀"})
		case "/api/auth/tools/token":
			if f.refuse != "" {
				writeJSON(w, 403, map[string]string{"detail": f.refuse})
				return
			}
			if !f.logins[body["login_token"]] {
				writeJSON(w, 401, map[string]string{"detail": "Prism 로그인이 끝났습니다"})
				return
			}
			writeJSON(w, 201, map[string]string{"token": "short-" + body["tool"]})
		case "/api/auth/tools/logout":
			delete(f.logins, body["login_token"])
			w.WriteHeader(204)
		case "/v1/key":
			if f.isKeyBad || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
				writeJSON(w, 401, map[string]any{"error": map[string]string{"message": "거절"}})
				return
			}
			writeJSON(w, 200, map[string]string{"team": "IT팀", "service": "Claude Code"})
		}
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakePrism) login(t *testing.T, home string) (ApplyResult, error) {
	t.Helper()
	request := newLoginRequest(ApplyOptions{GatewayURL: f.URL, EnableClaude: true, EnableCodex: true})
	page, err := url.Parse(request.page(f.URL, 50000))
	if err != nil {
		t.Fatal(err)
	}
	query := page.Query()
	// 콘솔의 승인 화면이 받는 형식(ConnectPage.tsx)
	if query.Get("connect") != "50000" || len(query.Get("challenge")) != 43 || len(query.Get("state")) < 16 || query.Get("name") == "" {
		t.Fatalf("승인 화면 주소가 이상함: %s", page)
	}
	f.challenge = query.Get("challenge")
	return finishLogin(context.Background(), home, f.URL, "good-code", request)
}

func write(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

func readClaude(t *testing.T, home string) (doc, env map[string]any) {
	t.Helper()
	raw, _ := os.ReadFile(claudeSettingsPath(home))
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	env, _ = doc["env"].(map[string]any)
	return doc, env
}

func TestLoginConnectsAndDisconnectRestores(t *testing.T) {
	f, home := newFakePrism(t), t.TempDir()
	write(t, claudeSettingsPath(home), `{"model":"opus","apiKeyHelper":"my-helper","env":{"ANTHROPIC_API_KEY":"my-own","KEEP":"1"}}`)
	write(t, codexConfigPath(home), "model = \"o3\"\n\n[mcp_servers.a]\ncommand = \"a\"\n")

	res, err := f.login(t, home)
	if err != nil {
		t.Fatal(err)
	}
	if !res.Status.ClaudeLogin || !res.Status.CodexLogin {
		t.Fatalf("로그인으로 연결되지 않음: %+v", res.Status)
	}
	doc, env := readClaude(t, home)
	if !isPrismHelper(doc["apiKeyHelper"]) || env["ANTHROPIC_API_KEY"] != nil || env["ANTHROPIC_AUTH_TOKEN"] != nil || env["KEEP"] != "1" {
		t.Fatalf("Claude 설정이 이상함: %v", doc)
	}
	codex, _ := os.ReadFile(codexConfigPath(home))
	if !strings.Contains(string(codex), "[model_providers.prism.auth]") || !strings.Contains(string(codex), `args = ["token", "codex"]`) || strings.Contains(string(codex), "http_headers") {
		t.Fatalf("Codex 설정이 이상함:\n%s", codex)
	}
	if _, err := os.Stat(installedPath(home)); err != nil {
		t.Fatalf("프로그램을 설치하지 않음: %v", err)
	}

	var out bytes.Buffer
	if err := printToken(home, toolCodex, &out); err != nil || out.String() != "short-codex" {
		t.Fatalf("토큰 = %q, %v", out.String(), err)
	}

	// 다시 로그인하면 옛 로그인은 끊기고, 원래 설정은 그대로 기억한다
	if _, err := f.login(t, home); err != nil {
		t.Fatal(err)
	}
	if len(f.logins) != 1 || !f.logins["login-2"] {
		t.Fatalf("옛 로그인이 남음: %v", f.logins)
	}

	if _, err := runDisconnect(context.Background(), home); err != nil {
		t.Fatal(err)
	}
	doc, env = readClaude(t, home)
	if doc["apiKeyHelper"] != "my-helper" || doc["model"] != "opus" || env["ANTHROPIC_API_KEY"] != "my-own" || env["ANTHROPIC_BASE_URL"] != nil {
		t.Fatalf("원래 설정으로 돌아가지 않음: %v", doc)
	}
	codex, _ = os.ReadFile(codexConfigPath(home))
	if strings.Contains(string(codex), "prism") || !strings.Contains(string(codex), `model = "o3"`) || !strings.Contains(string(codex), "[mcp_servers.a]") {
		t.Fatalf("Codex 설정이 돌아가지 않음:\n%s", codex)
	}
	if len(f.logins) != 0 {
		t.Fatal("서버의 로그인이 남음")
	}
	if err := printToken(home, toolClaude, &out); err != errNoLogin {
		t.Fatalf("로그아웃한 뒤의 오류 = %v", err)
	}
}

func TestLoginReplacesKeyAndBack(t *testing.T) {
	f, home := newFakePrism(t), t.TempDir()
	both := ApplyOptions{GatewayURL: f.URL, APIKey: "prism-my-key", EnableClaude: true, EnableCodex: true}
	if _, err := runApply(context.Background(), home, both); err != nil {
		t.Fatal(err)
	}
	if _, err := f.login(t, home); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{claudeSettingsPath(home), codexConfigPath(home)} {
		if raw, _ := os.ReadFile(path); strings.Contains(string(raw), "prism-my-key") {
			t.Fatalf("로그인했는데 키가 남음:\n%s", raw)
		}
	}
	// 한 도구만 키로 바꾸면 다른 도구의 로그인은 남는다
	one := both
	one.EnableCodex = false
	if res, err := runApply(context.Background(), home, one); err != nil || res.Status.ClaudeLogin || !res.Status.CodexLogin || len(f.logins) != 1 {
		t.Fatalf("한 도구만 키로 바꾸기: %+v, %v, %v", res.Status, err, f.logins)
	}
	if res, err := runApply(context.Background(), home, both); err != nil || res.Status.CodexLogin || len(f.logins) != 0 {
		t.Fatalf("모두 키로 바꾸기: %+v, %v, %v", res.Status, err, f.logins)
	}
	if _, err := runDisconnect(context.Background(), home); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(claudeSettingsPath(home)); strings.Contains(string(raw), "prism") {
		t.Fatalf("해제했는데 Prism 설정이 남음: %s", raw)
	}
}

func TestRefusedLoginChangesNothing(t *testing.T) {
	f, home := newFakePrism(t), t.TempDir()
	original := `{"model":"opus"}`
	write(t, claudeSettingsPath(home), original)
	f.isKeyBad = true
	if _, err := f.login(t, home); err == nil {
		t.Fatal("게이트웨이가 거절했는데 연결함")
	}
	if raw, _ := os.ReadFile(claudeSettingsPath(home)); string(raw) != original {
		t.Fatalf("설정을 바꿈: %s", raw)
	}
	if _, err := loadLogin(home); err != errNoLogin || len(f.logins) != 0 {
		t.Fatalf("로그인이 남음: %v, %v", err, f.logins)
	}
}

func TestTokenShowsServerReason(t *testing.T) {
	f, home := newFakePrism(t), t.TempDir()
	if _, err := f.login(t, home); err != nil {
		t.Fatal(err)
	}
	f.refuse = "사용이 중지된 계정입니다"
	var out bytes.Buffer
	if err := printToken(home, toolClaude, &out); err == nil || err.Error() != f.refuse || out.Len() != 0 {
		t.Fatalf("오류 = %v, 출력 = %q", err, out.String())
	}
}

func TestLoginIsSealed(t *testing.T) {
	sealed, err := protect([]byte("prism-login-secret"))
	if err != nil {
		t.Fatal(err)
	}
	if plain, err := unprotect(sealed); err != nil || string(plain) != "prism-login-secret" {
		t.Fatalf("풀지 못함: %q, %v", plain, err)
	}
}
