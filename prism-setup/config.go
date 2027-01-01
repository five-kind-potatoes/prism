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
	ClaudeLogin     bool   `json:"claude_login"` // Prism 키가 아니라 로그인으로 연결했는지

	CodexConnected bool   `json:"codex_connected"`
	CodexGateway   string `json:"codex_gateway"`
	CodexModel     string `json:"codex_model"`
	CodexPath      string `json:"codex_path"`
	CodexLogin     bool   `json:"codex_login"`
}

// ApplyOptions는 Claude Code와 Codex 설정에 반영할 값이다.
type ApplyOptions struct {
	GatewayURL   string `json:"gateway_url"`
	APIKey       string `json:"api_key"`
	ClaudeAlias  string `json:"claude_alias"`
	CodexAlias   string `json:"codex_alias"`
	EnableClaude bool   `json:"enable_claude"`
	EnableCodex  bool   `json:"enable_codex"`
	EnableMCP    bool   `json:"enable_mcp"`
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
				discovery, _ := envMap["CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"].(string)
				_, hasState := os.Stat(claudeStatePath(home))
				isLogin := isPrismHelper(doc["apiKeyHelper"])
				if base != "" && (token != "" || isLogin) && (hasState == nil || discovery == "1") {
					st.ClaudeConnected = true
					st.ClaudeGateway = base
					st.ClaudeModel = model
					st.ClaudeLogin = isLogin && token == ""
				}
			}
		}
	}

	if raw, err := os.ReadFile(st.CodexPath); err == nil {
		doc := parseTOML(string(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})))
		provLine, hasProv := doc.findTopKey("model_provider")
		prismSec, hasPrism := doc.findSection("model_providers.prism")
		if hasProv && strings.Contains(provLine, `"prism"`) && hasPrism {
			st.CodexConnected = true
			if modelLine, ok := doc.findTopKey("model"); ok {
				st.CodexModel = extractTomlString(modelLine, "model")
			}
			st.CodexGateway = extractTomlString(prismSec, "base_url")
			_, st.CodexLogin = doc.findSection("model_providers.prism.auth")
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

// savedValue는 Prism이 덮어쓰기 전에 원래 존재하던 설정 값을 기록한다.
type savedValue struct {
	Exists bool `json:"exists"`
	Value  any  `json:"value,omitempty"`
}

// claudeSavedState는 ~/.claude/settings.json에서 Prism이 바꾼 항목의 원래 값만 저장한다.
// 연결 후 사용자가 새로 추가한 다른 설정은 그대로 유지하고, 해제 시 원래 쓰던 모델·주소를 복원한다.
type claudeSavedState struct {
	HadFile             bool                  `json:"had_file"`
	HadEnv              bool                  `json:"had_env"`
	OrigEnv             map[string]savedValue `json:"orig_env"`
	OrigModel           savedValue            `json:"orig_model"`
	OrigAvailableModels savedValue            `json:"orig_available_models"`
	// 로그인으로 연결할 때만 바꾸는 항목. 키로만 연결했으면 비어 있다
	OrigHelper *savedValue `json:"orig_helper,omitempty"`
	OrigAPIKey *savedValue `json:"orig_api_key,omitempty"`
}

// codexSavedState는 ~/.codex/config.toml에서 Prism이 바꾼 항목의 원래 줄만 저장한다.
// 기존 MCP 서버 등 다른 섹션과 연결 후 추가한 설정을 전혀 건드리지 않고 원래 값만 복원한다.
type codexSavedState struct {
	HadFile          bool   `json:"had_file"`
	HadModel         bool   `json:"had_model"`
	OrigModelLine    string `json:"orig_model_line,omitempty"`
	HadProvider      bool   `json:"had_provider"`
	OrigProviderLine string `json:"orig_provider_line,omitempty"`
	HadPrismSection  bool   `json:"had_prism_section"`
	OrigPrismSection string `json:"orig_prism_section,omitempty"`
}

func claudeStatePath(home string) string {
	return filepath.Join(home, ".claude", ".prism-state.json")
}

func codexStatePath(home string) string {
	return filepath.Join(home, ".codex", ".prism-state.json")
}

// ApplyClaudeConfig는 ~/.claude/settings.json에 Prism env 항목과 availableModels 제한을 안전하게 병합한다.
// availableModels를 지정해 기본 내장 모델(Fable 등)을 숨기고 관리자 콘솔이 허용한 별칭만 선택하게 한다.
func ApplyClaudeConfig(home, gatewayURL string, cred credential, modelAlias string, availableModels []string) error {
	path := claudeSettingsPath(home)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}

	doc := map[string]any{}
	hadFile := false
	var rawExisting []byte
	if raw, err := os.ReadFile(path); err == nil {
		hadFile = true
		rawExisting = raw
		trimmed := bytes.TrimSpace(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))
		if len(trimmed) > 0 {
			if err := json.Unmarshal(trimmed, &doc); err != nil {
				return fmt.Errorf("기존 %s 파일의 JSON 형식이 올바르지 않습니다: %w", path, err)
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	base := normalizeGatewayURL(gatewayURL)
	if hadFile && !isClaudePrismDoc(doc, base) {
		backupIfMissing(path, rawExisting)
	}
	// 최초 연결 시점에만 Prism이 덮어쓸 원래 값을 기록한다.
	// 이전 버전(상태 파일 없음)으로 이미 연결된 상태라면 현재 Prism 값을 원래 값으로 저장하지 않는다.
	statePath := claudeStatePath(home)
	if _, err := os.Stat(statePath); errors.Is(err, os.ErrNotExist) {
		if !isClaudePrismDoc(doc, base) {
			if err := writeStateJSON(statePath, snapshotClaudeState(doc, hadFile)); err != nil {
				return err
			}
		} else if bakRaw, err := os.ReadFile(path + ".prism.bak"); err == nil {
			var bakDoc map[string]any
			trimmedBak := bytes.TrimSpace(bytes.TrimPrefix(bakRaw, []byte{0xEF, 0xBB, 0xBF}))
			if len(trimmedBak) > 0 && json.Unmarshal(trimmedBak, &bakDoc) == nil && !isClaudePrismDoc(bakDoc, base) {
				if err := writeStateJSON(statePath, snapshotClaudeState(bakDoc, true)); err != nil {
					return err
				}
			}
		}
	}

	envMap, ok := doc["env"].(map[string]any)
	if !ok || envMap == nil {
		envMap = map[string]any{}
	}
	alias := strings.TrimSpace(modelAlias)
	if alias == "" {
		alias = "prism-auto"
	}
	envMap["ANTHROPIC_BASE_URL"] = base
	if cred.program == "" {
		envMap["ANTHROPIC_AUTH_TOKEN"] = strings.TrimSpace(cred.key)
		if isPrismHelper(doc["apiKeyHelper"]) {
			delete(doc, "apiKeyHelper")
		}
	} else {
		if err := saveBeforeLogin(statePath, doc, envMap); err != nil {
			return err
		}
		// 이 두 값이 남아 있으면 Claude Code가 로그인보다 먼저 쓴다
		delete(envMap, "ANTHROPIC_AUTH_TOKEN")
		delete(envMap, "ANTHROPIC_API_KEY")
		doc["apiKeyHelper"] = claudeHelper(cred.program)
	}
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

// saveBeforeLogin은 로그인으로 연결할 때만 바꾸는 항목의 원래 값을 상태 파일에 더한다.
func saveBeforeLogin(statePath string, doc, envMap map[string]any) error {
	var saved claudeSavedState
	if raw, err := os.ReadFile(statePath); err != nil || json.Unmarshal(raw, &saved) != nil {
		// 상태 파일이 없는 이전 버전의 연결. 원래 값을 모르므로 해제하면 Prism 항목만 지운다
		saved = claudeSavedState{HadFile: true}
	}
	if saved.OrigHelper == nil {
		value, ok := doc["apiKeyHelper"]
		ok = ok && !isPrismHelper(value)
		saved.OrigHelper = &savedValue{Exists: ok}
		if ok {
			saved.OrigHelper.Value = value
		}
	}
	if saved.OrigAPIKey == nil {
		value, ok := envMap["ANTHROPIC_API_KEY"]
		saved.OrigAPIKey = &savedValue{Exists: ok, Value: value}
	}
	return writeStateJSON(statePath, saved)
}

func uniqueAliases(primary string, extras []string) []string {
	seen := map[string]bool{}
	out := []string{}
	add := func(s string) {
		s = strings.TrimSpace(s)
		if s == "" || seen[s] {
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

// DisconnectClaudeConfig는 ~/.claude/settings.json에서 Prism이 바꾼 항목만 원래 값으로 복원한다.
// 연결 후 사용자가 추가한 다른 설정(권한, 훅, MCP 등)은 유지한다.
func DisconnectClaudeConfig(home string) error {
	path := claudeSettingsPath(home)
	statePath := claudeStatePath(home)
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		_ = os.Remove(statePath)
		return nil
	}
	if err != nil {
		return err
	}
	trimmed := bytes.TrimSpace(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))
	if len(trimmed) == 0 {
		_ = os.Remove(statePath)
		return nil
	}
	var doc map[string]any
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return err
	}

	var saved claudeSavedState
	hasSaved := false
	if stateRaw, err := os.ReadFile(statePath); err == nil && json.Unmarshal(stateRaw, &saved) == nil {
		hasSaved = true
	} else if bakRaw, err := os.ReadFile(path + ".prism.bak"); err == nil {
		// 이전 버전에서 연결해 상태 파일은 없지만 백업이 남아 있으면 원래 값만 복원한다.
		var bakDoc map[string]any
		trimmedBak := bytes.TrimSpace(bytes.TrimPrefix(bakRaw, []byte{0xEF, 0xBB, 0xBF}))
		if len(trimmedBak) > 0 && json.Unmarshal(trimmedBak, &bakDoc) == nil && !isClaudePrismDoc(bakDoc, "") {
			saved = snapshotClaudeState(bakDoc, true)
			hasSaved = true
		}
	}

	if isPrismHelper(doc["apiKeyHelper"]) {
		delete(doc, "apiKeyHelper")
	}
	envMap, hasEnv := doc["env"].(map[string]any)
	if hasSaved {
		if _, has := doc["apiKeyHelper"]; !has && saved.OrigHelper != nil && saved.OrigHelper.Exists {
			doc["apiKeyHelper"] = saved.OrigHelper.Value
		}
		if _, has := envMap["ANTHROPIC_API_KEY"]; !has && saved.OrigAPIKey != nil && saved.OrigAPIKey.Exists {
			if envMap == nil {
				envMap, hasEnv = map[string]any{}, true
			}
			envMap["ANTHROPIC_API_KEY"] = saved.OrigAPIKey.Value
		}
		for _, k := range prismClaudeEnvKeys {
			orig := saved.OrigEnv[k]
			if orig.Exists {
				if envMap == nil {
					envMap = map[string]any{}
					hasEnv = true
				}
				envMap[k] = orig.Value
			} else if hasEnv {
				delete(envMap, k)
			}
		}
		if hasEnv {
			if len(envMap) == 0 && !saved.HadEnv {
				delete(doc, "env")
			} else {
				doc["env"] = envMap
			}
		}
		if saved.OrigModel.Exists {
			doc["model"] = saved.OrigModel.Value
		} else {
			delete(doc, "model")
		}
		if saved.OrigAvailableModels.Exists {
			doc["availableModels"] = saved.OrigAvailableModels.Value
		} else {
			delete(doc, "availableModels")
		}
	} else {
		// 이전 버전에서 연결해 상태 파일이 없는 경우 기존과 동일하게 Prism 항목만 제거한다.
		if hasEnv {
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
	}

	if err := writeJSONFile(path, doc); err != nil {
		return err
	}
	_ = os.Remove(statePath)
	return nil
}

// ApplyCodexConfig는 ~/.codex/config.toml의 기존 설정(MCP 서버 등)을 보존하면서
// Prism 연결에 필요한 최상위 model·model_provider와 [model_providers.prism] 섹션만 병합한다.
func ApplyCodexConfig(home, gatewayURL string, cred credential, modelAlias string) error {
	path := codexConfigPath(home)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}

	var existing string
	var rawExisting []byte
	hadFile := false
	if raw, err := os.ReadFile(path); err == nil {
		hadFile = true
		rawExisting = raw
		existing = string(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	doc := parseTOML(existing)
	if hadFile && !isCodexPrismDoc(existing, doc) {
		backupIfMissing(path, rawExisting)
	}

	// 최초 연결 시점에만 Prism이 덮어쓸 원래 값만 저장한다.
	// 이전 버전(상태 파일 없음)으로 이미 연결된 상태라면 현재 Prism 값을 원래 값으로 저장하지 않는다.
	statePath := codexStatePath(home)
	if _, err := os.Stat(statePath); errors.Is(err, os.ErrNotExist) {
		if !isCodexPrismDoc(existing, doc) {
			if err := writeStateJSON(statePath, snapshotCodexState(doc, hadFile)); err != nil {
				return err
			}
		} else if bakRaw, err := os.ReadFile(path + ".prism.bak"); err == nil {
			bakText := string(bytes.TrimPrefix(bakRaw, []byte{0xEF, 0xBB, 0xBF}))
			bakDoc := parseTOML(bakText)
			if !isCodexPrismDoc(bakText, bakDoc) {
				if err := writeStateJSON(statePath, snapshotCodexState(bakDoc, true)); err != nil {
					return err
				}
			}
		}
	}

	base := normalizeGatewayURL(gatewayURL) + "/v1"
	alias := strings.TrimSpace(modelAlias)
	if alias == "" {
		alias = "prism-auto"
	}

	// 이전 버전이 최상위에 남겼을 수 있는 단독 마커 주석은 중복되지 않게 정리한다
	doc.removeTopLineExact(codexPrismMarker)
	doc.setTopKey("model", fmt.Sprintf("model = %q", alias))
	doc.setTopKey("model_provider", `model_provider = "prism"`)
	doc.setPrismProvider(base, cred)

	return os.WriteFile(path, []byte(doc.render()), 0o600)
}

// DisconnectCodexConfig는 ~/.codex/config.toml에서 기존 설정과 연결 후 추가한 MCP 설정을 그대로 둔 채
// Prism이 바꾼 model·model_provider·[model_providers.prism]만 원래 상태로 복원한다.
func DisconnectCodexConfig(home string) error {
	path := codexConfigPath(home)
	statePath := codexStatePath(home)

	var saved codexSavedState
	hasSaved := false
	if stateRaw, err := os.ReadFile(statePath); err == nil && json.Unmarshal(stateRaw, &saved) == nil {
		hasSaved = true
	}

	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		_ = os.Remove(statePath)
		return nil
	}
	if err != nil {
		return err
	}

	if hasSaved {
		doc := parseTOML(string(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})))
		doc.removeTopLineExact(codexPrismMarker)
		if saved.HadModel {
			doc.setTopKey("model", saved.OrigModelLine)
		} else {
			doc.removeTopKey("model")
		}
		if saved.HadProvider {
			doc.setTopKey("model_provider", saved.OrigProviderLine)
		} else {
			doc.removeTopKey("model_provider")
		}
		doc.removePrismProvider()
		if saved.HadPrismSection {
			doc.setSection("model_providers.prism", strings.Split(saved.OrigPrismSection, "\n"))
		}

		rendered := doc.render()
		if rendered == "" && !saved.HadFile {
			_ = os.Remove(path)
		} else if err := os.WriteFile(path, []byte(rendered), 0o600); err != nil {
			return err
		}
		_ = os.Remove(statePath)
		return nil
	}

	// 상태 파일이 없는 이전 버전 호환: 백업 파일에서 원래 model/model_provider만 꺼내 복원하고
	// 연결 뒤 추가한 MCP 설정은 보존한다. 백업이 없으면 Prism 항목만 제거한다.
	doc := parseTOML(string(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})))
	doc.removeTopLineExact(codexPrismMarker)
	bak := path + ".prism.bak"
	if bakRaw, err := os.ReadFile(bak); err == nil {
		bakText := string(bytes.TrimPrefix(bakRaw, []byte{0xEF, 0xBB, 0xBF}))
		bakDoc := parseTOML(bakText)
		if !isCodexPrismDoc(bakText, bakDoc) {
			if line, ok := bakDoc.findTopKey("model"); ok {
				doc.setTopKey("model", line)
			} else {
				doc.removeTopKey("model")
			}
			if line, ok := bakDoc.findTopKey("model_provider"); ok {
				doc.setTopKey("model_provider", line)
			} else {
				doc.removeTopKey("model_provider")
			}
			doc.removePrismProvider()
			rendered := doc.render()
			if err := os.WriteFile(path, []byte(rendered), 0o600); err != nil {
				return err
			}
			return nil
		}
	}
	if line, ok := doc.findTopKey("model_provider"); ok && strings.Contains(line, `"prism"`) {
		doc.removeTopKey("model_provider")
		doc.removeTopKey("model")
	}
	doc.removePrismProvider()
	rendered := doc.render()
	if rendered == "" {
		return os.Remove(path)
	}
	return os.WriteFile(path, []byte(rendered), 0o600)
}

func isClaudePrismDoc(doc map[string]any, gatewayBase string) bool {
	envMap, ok := doc["env"].(map[string]any)
	if !ok {
		return false
	}
	if d, _ := envMap["CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"].(string); d == "1" {
		return true
	}
	if tok, _ := envMap["ANTHROPIC_AUTH_TOKEN"].(string); strings.HasPrefix(tok, "prism-") {
		return true
	}
	if gatewayBase != "" {
		if base, _ := envMap["ANTHROPIC_BASE_URL"].(string); base != "" && normalizeGatewayURL(base) == gatewayBase {
			return true
		}
	}
	return false
}

func snapshotClaudeState(doc map[string]any, hadFile bool) claudeSavedState {
	origEnvMap, hadEnv := doc["env"].(map[string]any)
	st := claudeSavedState{
		HadFile: hadFile,
		HadEnv:  hadEnv,
		OrigEnv: map[string]savedValue{},
	}
	for _, k := range prismClaudeEnvKeys {
		if hadEnv {
			if v, ok := origEnvMap[k]; ok {
				st.OrigEnv[k] = savedValue{Exists: true, Value: v}
				continue
			}
		}
		st.OrigEnv[k] = savedValue{Exists: false}
	}
	if v, ok := doc["model"]; ok {
		st.OrigModel = savedValue{Exists: true, Value: v}
	}
	if v, ok := doc["availableModels"]; ok {
		st.OrigAvailableModels = savedValue{Exists: true, Value: v}
	}
	return st
}

func isCodexPrismDoc(raw string, doc tomlDoc) bool {
	if strings.Contains(raw, codexPrismMarker) {
		return true
	}
	if line, ok := doc.findTopKey("model_provider"); ok && strings.Contains(line, `"prism"`) {
		return true
	}
	_, hasPrism := doc.findSection("model_providers.prism")
	return hasPrism
}

func snapshotCodexState(doc tomlDoc, hadFile bool) codexSavedState {
	st := codexSavedState{HadFile: hadFile}
	if line, ok := doc.findTopKey("model"); ok {
		st.HadModel, st.OrigModelLine = true, line
	}
	if line, ok := doc.findTopKey("model_provider"); ok {
		st.HadProvider, st.OrigProviderLine = true, line
	}
	if sec, ok := doc.findSection("model_providers.prism"); ok {
		st.HadPrismSection, st.OrigPrismSection = true, sec
	}
	return st
}

func writeStateJSON(path string, v any) error {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return err
	}
	return os.WriteFile(path, buf.Bytes(), 0o600)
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
