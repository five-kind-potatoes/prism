package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// prismClaudeEnvKeys는 prism-setup이 ~/.claude/settings.json의 env에 관리하는 항목들이다.
var prismClaudeEnvKeys = []string{
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_MODEL",
	"ANTHROPIC_DEFAULT_HAIKU_MODEL",
	"ANTHROPIC_DEFAULT_SONNET_MODEL",
	"ANTHROPIC_DEFAULT_OPUS_MODEL",
	"CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
}

const codexPrismMarker = "# Prism Gateway 연결 설정 (prism-setup 자동 생성)"

// KeyInfo는 GET /v1/key 응답이다.
type KeyInfo struct {
	Team    string `json:"team"`
	Service string `json:"service"`
}

// ToolStatus는 현재 PC의 Claude Code / Codex 연결 상태다.
type ToolStatus struct {
	ClaudeConnected bool   `json:"claude_connected"`
	ClaudeGateway   string `json:"claude_gateway"`
	ClaudeModel     string `json:"claude_model"`
	ClaudePath      string `json:"claude_path"`

	CodexConnected bool   `json:"codex_connected"`
	CodexGateway   string `json:"codex_gateway"`
	CodexModel     string `json:"codex_model"`
	CodexPath      string `json:"codex_path"`
}

// ApplyOptions는 Claude Code와 Codex 설정에 반영할 값이다.
type ApplyOptions struct {
	GatewayURL  string `json:"gateway_url"`
	APIKey      string `json:"api_key"`
	ClaudeAlias string `json:"claude_alias"`
	CodexAlias  string `json:"codex_alias"`
	EnableClaude bool  `json:"enable_claude"`
	EnableCodex  bool  `json:"enable_codex"`
}

// ApplyResult는 설정 적용 결과다.
type ApplyResult struct {
	ClaudeUpdated bool       `json:"claude_updated"`
	CodexUpdated  bool       `json:"codex_updated"`
	EnvNote       string     `json:"env_note,omitempty"`
	Status        ToolStatus `json:"status"`
}

func normalizeGatewayURL(raw string) string {
	u := strings.TrimSpace(raw)
	if u == "" {
		return "http://localhost:8002"
	}
	u = strings.TrimRight(u, "/")
	u = strings.TrimSuffix(u, "/v1")
	return u
}

// VerifyKey는 Prism 게이트웨이의 GET /v1/key로 가상 키가 유효한지 확인한다.
func VerifyKey(ctx context.Context, client *http.Client, gatewayURL, apiKey string) (KeyInfo, error) {
	base := normalizeGatewayURL(gatewayURL)
	key := strings.TrimSpace(apiKey)
	if key == "" {
		return KeyInfo{}, errors.New("Prism 키를 입력해 주세요")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/v1/key", nil)
	if err != nil {
		return KeyInfo{}, fmt.Errorf("Gateway 주소 형식이 올바르지 않습니다: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := client.Do(req)
	if err != nil {
		return KeyInfo{}, fmt.Errorf("Prism 게이트웨이(%s)에 연결할 수 없습니다: %w", base, err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		var errResp struct {
			Error struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(body, &errResp) == nil && errResp.Error.Message != "" {
			return KeyInfo{}, errors.New(errResp.Error.Message)
		}
		return KeyInfo{}, fmt.Errorf("키 확인 실패 (HTTP %d)", resp.StatusCode)
	}

	var info KeyInfo
	if err := json.Unmarshal(body, &info); err != nil || info.Team == "" {
		return KeyInfo{}, errors.New("Prism 게이트웨이 응답을 읽지 못했습니다")
	}
	return info, nil
}

// FetchAliases는 GET /v1/models로 이 키에서 쓸 수 있는 모델 별칭 목록을 가져온다.
func FetchAliases(ctx context.Context, client *http.Client, gatewayURL, apiKey string) ([]string, error) {
	return FetchAliasesForProvider(ctx, client, gatewayURL, apiKey, "")
}

// FetchAliasesForProvider는 공급사(anthropic, openai)에 맞는 별칭 목록을 조회한다.
func FetchAliasesForProvider(ctx context.Context, client *http.Client, gatewayURL, apiKey, provider string) ([]string, error) {
	base := normalizeGatewayURL(gatewayURL)
	target := base + "/v1/models"
	if provider != "" {
		target += "?provider=" + provider
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(apiKey))
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("모델 목록 조회 실패 (HTTP %d)", resp.StatusCode)
	}
	var parsed struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&parsed); err != nil {
		return nil, err
	}
	out := make([]string, 0, len(parsed.Data))
	for _, item := range parsed.Data {
		if item.ID != "" && item.ID != "prism-auto" {
			out = append(out, item.ID)
		}
	}
	return out, nil
}

// PickDefaultAliases는 사용 가능한 별칭 목록에서 Claude Code / Codex용 기본 별칭을 고른다.
func PickDefaultAliases(aliases []string) (claudeAlias, codexAlias string) {
	find := func(keywords ...string) string {
		for _, kw := range keywords {
			for _, a := range aliases {
				if strings.Contains(strings.ToLower(a), kw) {
					return a
				}
			}
		}
		if len(aliases) > 0 {
			return aliases[0]
		}
		return ""
	}
	claudeAlias = find("claude", "smart", "high")
	if claudeAlias == "" {
		claudeAlias = "prism-smart"
	}
	codexAlias = find("codex", "fast", "gpt")
	if codexAlias == "" {
		codexAlias = "prism-fast"
	}
	return claudeAlias, codexAlias
}

func claudeSettingsPath(home string) string {
	return filepath.Join(home, ".claude", "settings.json")
}

func codexConfigPath(home string) string {
	return filepath.Join(home, ".codex", "config.toml")
}

// InspectStatus는 현재 홈 디렉터리의 Claude Code / Codex 설정에서 Prism 연결 여부를 읽는다.
func InspectStatus(home string) ToolStatus {
	st := ToolStatus{
		ClaudePath: claudeSettingsPath(home),
		CodexPath:  codexConfigPath(home),
	}

	if raw, err := os.ReadFile(st.ClaudePath); err == nil {
		raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
		var doc map[string]any
		if json.Unmarshal(raw, &doc) == nil {
			if envMap, ok := doc["env"].(map[string]any); ok {
				base, _ := envMap["ANTHROPIC_BASE_URL"].(string)
				token, _ := envMap["ANTHROPIC_AUTH_TOKEN"].(string)
				model, _ := envMap["ANTHROPIC_MODEL"].(string)
				if base != "" && token != "" {
					st.ClaudeConnected = true
					st.ClaudeGateway = base
					st.ClaudeModel = model
				}
			}
		}
	}

	if raw, err := os.ReadFile(st.CodexPath); err == nil {
		text := string(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))
		if strings.Contains(text, `model_provider = "prism"`) || strings.Contains(text, "[model_providers.prism]") {
			st.CodexConnected = true
			st.CodexModel = extractTomlString(text, "model")
			st.CodexGateway = extractTomlString(text, "base_url")
		}
	}
	return st
}

func extractTomlString(text, key string) string {
	prefix := key + " ="
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if !strings.HasPrefix(trimmed, prefix) {
			continue
		}
		_, val, ok := strings.Cut(trimmed, "=")
		if !ok {
			continue
		}
		val = strings.TrimSpace(val)
		if len(val) >= 2 && val[0] == '"' && val[len(val)-1] == '"' {
			return val[1 : len(val)-1]
		}
	}
	return ""
}

// ApplyClaudeConfig는 ~/.claude/settings.json에 Prism env 항목과 availableModels 제한을 안전하게 병합한다.
// availableModels를 지정해 기본 내장 모델(Fable 등)을 숨기고 관리자 콘솔이 허용한 별칭만 선택하게 한다.
func ApplyClaudeConfig(home, gatewayURL, apiKey, modelAlias string, availableModels []string) error {
	path := claudeSettingsPath(home)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}

	doc := map[string]any{}
	if raw, err := os.ReadFile(path); err == nil {
		backupIfMissing(path, raw)
		trimmed := bytes.TrimSpace(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))
		if len(trimmed) > 0 {
			if err := json.Unmarshal(trimmed, &doc); err != nil {
				return fmt.Errorf("기존 %s 파일의 JSON 형식이 올바르지 않습니다: %w", path, err)
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	envMap, ok := doc["env"].(map[string]any)
	if !ok || envMap == nil {
		envMap = map[string]any{}
	}
	base := normalizeGatewayURL(gatewayURL)
	alias := strings.TrimSpace(modelAlias)
	if alias == "" {
		alias = "prism-smart"
	}
	envMap["ANTHROPIC_BASE_URL"] = base
	envMap["ANTHROPIC_AUTH_TOKEN"] = strings.TrimSpace(apiKey)
	envMap["ANTHROPIC_MODEL"] = alias
	envMap["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = alias
	envMap["ANTHROPIC_DEFAULT_SONNET_MODEL"] = alias
	envMap["ANTHROPIC_DEFAULT_OPUS_MODEL"] = alias
	envMap["CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"] = "1"
	doc["env"] = envMap

	allowed := uniqueAliases(alias, availableModels)
	doc["model"] = alias
	doc["availableModels"] = allowed

	return writeJSONFile(path, doc)
}

func uniqueAliases(primary string, extras []string) []string {
	seen := map[string]bool{}
	out := []string{}
	add := func(s string) {
		s = strings.TrimSpace(s)
		if s == "" || s == "prism-auto" || seen[s] {
			return
		}
		seen[s] = true
		out = append(out, s)
	}
	add(primary)
	for _, e := range extras {
		add(e)
	}
	return out
}

// DisconnectClaudeConfig는 ~/.claude/settings.json에서 Prism이 추가한 항목만 제거한다.
func DisconnectClaudeConfig(home string) error {
	path := claudeSettingsPath(home)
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
	if envMap, ok := doc["env"].(map[string]any); ok {
		for _, k := range prismClaudeEnvKeys {
			delete(envMap, k)
		}
		if len(envMap) == 0 {
			delete(doc, "env")
		} else {
			doc["env"] = envMap
		}
	}
	delete(doc, "availableModels")
	delete(doc, "model")
	return writeJSONFile(path, doc)
}

// ApplyCodexConfig는 ~/.codex/config.toml을 Prism 게이트웨이용으로 작성하고 기존 파일을 백업한다.
// env_key 대신 http_headers로 인증해 환경변수 재시작 없이 바로 동작하게 한다.
func ApplyCodexConfig(home, gatewayURL, apiKey, modelAlias string) error {
	path := codexConfigPath(home)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	if raw, err := os.ReadFile(path); err == nil {
		if !strings.Contains(string(raw), codexPrismMarker) {
			backupIfMissing(path, raw)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	base := normalizeGatewayURL(gatewayURL) + "/v1"
	alias := strings.TrimSpace(modelAlias)
	if alias == "" {
		alias = "prism-fast"
	}
	authHeader := "Bearer " + strings.TrimSpace(apiKey)
	content := fmt.Sprintf(`%s
model = %q
model_provider = "prism"

[model_providers.prism]
name = "Prism Gateway"
base_url = %q
wire_api = "responses"
http_headers = { "Authorization" = %q }
`, codexPrismMarker, alias, base, authHeader)

	return os.WriteFile(path, []byte(content), 0o600)
}

// DisconnectCodexConfig는 백업해 둔 ~/.codex/config.toml을 복원하거나 Prism이 만든 파일을 지운다.
func DisconnectCodexConfig(home string) error {
	path := codexConfigPath(home)
	bak := path + ".prism.bak"
	if raw, err := os.ReadFile(bak); err == nil {
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			return err
		}
		_ = os.Remove(bak)
		return nil
	}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if strings.Contains(string(raw), codexPrismMarker) {
		return os.Remove(path)
	}
	return nil
}

func backupIfMissing(path string, raw []byte) {
	bak := path + ".prism.bak"
	if _, err := os.Stat(bak); err == nil {
		return
	}
	_ = os.WriteFile(bak, raw, 0o600)
}

func writeJSONFile(path string, doc map[string]any) error {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(doc); err != nil {
		return err
	}
	return os.WriteFile(path, buf.Bytes(), 0o600)
}

func defaultHTTPClient() *http.Client {
	return &http.Client{Timeout: 8 * time.Second}
}
