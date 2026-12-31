package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// 서버의 console-api/app/tool_login.py와 이름이 같아야 한다
const (
	toolClaude = "claude_code"
	toolCodex  = "codex"
)

// savedLogin은 이 PC에 저장하는 로그인이다. 짧은 토큰은 저장하지 않고 필요할 때마다 받는다.
type savedLogin struct {
	Console   string    `json:"console"`
	Name      string    `json:"name"`
	Team      string    `json:"team"`
	ExpiresAt time.Time `json:"expires_at"`
	Secret    string    `json:"secret"` // 로그인 토큰. protect로 감싼 뒤 base64로 적는다
	token     string
}

func dataDir(home string) string {
	if runtime.GOOS == "windows" {
		return filepath.Join(home, "AppData", "Local", "Prism")
	}
	return filepath.Join(home, ".prism")
}

func loginPath(home string) string { return filepath.Join(dataDir(home), "login.json") }

func installedPath(home string) string {
	name := "prism-setup"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return filepath.Join(dataDir(home), name)
}

func saveLogin(home string, l savedLogin) error {
	sealed, err := protect([]byte(l.token))
	if err != nil {
		return fmt.Errorf("로그인을 이 PC에 저장하지 못했습니다: %w", err)
	}
	l.Secret = base64.StdEncoding.EncodeToString(sealed)
	if err := os.MkdirAll(dataDir(home), 0o700); err != nil {
		return err
	}
	return writeStateJSON(loginPath(home), l)
}

var errNoLogin = errors.New("Prism에 로그인하지 않았습니다. 연결 프로그램에서 로그인해 주세요")

func loadLogin(home string) (savedLogin, error) {
	var l savedLogin
	raw, err := os.ReadFile(loginPath(home))
	if err != nil {
		return l, errNoLogin
	}
	if json.Unmarshal(raw, &l) != nil {
		return l, errNoLogin
	}
	sealed, err := base64.StdEncoding.DecodeString(l.Secret)
	if err != nil {
		return l, errNoLogin
	}
	token, err := unprotect(sealed)
	if err != nil || len(token) == 0 {
		return l, errNoLogin
	}
	l.token = string(token)
	return l, nil
}

// callConsole은 콘솔 API를 부른다. 거절하면 서버가 보낸 안내 글을 그대로 돌려준다.
func callConsole(ctx context.Context, client *http.Client, console, path string, body, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(console, "/")+"/api"+path, bytes.NewReader(raw))
	if err != nil {
		return fmt.Errorf("Prism 콘솔 주소 형식이 올바르지 않습니다: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("Prism 콘솔(%s)에 연결할 수 없습니다: %w", console, err)
	}
	defer resp.Body.Close()
	answer, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		var refused struct {
			Detail string `json:"detail"`
		}
		if json.Unmarshal(answer, &refused) == nil && refused.Detail != "" {
			return errors.New(refused.Detail)
		}
		return fmt.Errorf("Prism 콘솔이 요청을 처리하지 못했습니다 (HTTP %d)", resp.StatusCode)
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(answer, out); err != nil {
		return errors.New("Prism 콘솔 응답을 읽지 못했습니다")
	}
	return nil
}

func requestToken(ctx context.Context, client *http.Client, l savedLogin, tool string) (string, error) {
	var got struct {
		Token string `json:"token"`
	}
	err := callConsole(ctx, client, l.Console, "/auth/tools/token", map[string]string{"login_token": l.token, "tool": tool}, &got)
	if err == nil && got.Token == "" {
		err = errors.New("Prism 콘솔 응답을 읽지 못했습니다")
	}
	return got.Token, err
}

func requestLogout(ctx context.Context, client *http.Client, l savedLogin) error {
	return callConsole(ctx, client, l.Console, "/auth/tools/logout", map[string]string{"login_token": l.token}, nil)
}

// printToken은 Claude Code와 Codex가 부르는 명령이다. 표준 출력에는 토큰만 쓴다.
// 받은 토큰을 저장해 두지 않는다. 그래야 계정이나 팀이 막혔을 때 도구가 다시 시도하지 않고 바로 안내를 보인다.
func printToken(home, tool string, stdout io.Writer) error {
	if tool != toolClaude && tool != toolCodex {
		return fmt.Errorf("쓸 수 있는 도구는 %s, %s입니다", toolClaude, toolCodex)
	}
	l, err := loadLogin(home)
	if err != nil {
		return err
	}
	// Codex는 5초까지만 기다린다
	token, err := requestToken(context.Background(), &http.Client{Timeout: 4 * time.Second}, l, tool)
	if err != nil {
		return err
	}
	_, err = io.WriteString(stdout, token)
	return err
}

// dropLogin은 이 PC의 로그인을 지운다. 콘솔에 알리지 못해도 PC에서는 지운다.
func dropLogin(ctx context.Context, home string) (note string) {
	l, err := loadLogin(home)
	if err == nil && requestLogout(ctx, defaultHTTPClient(), l) != nil {
		note = "콘솔에 연결할 수 없어 서버의 로그인은 지우지 못했습니다. PC에서는 지웠습니다."
	}
	_ = os.Remove(loginPath(home))
	return note
}

// installSelf는 이 프로그램을 정해진 곳에 복사한다. 내려받은 파일을 지워도 도구가 토큰을 계속 받게 한다.
func installSelf(home string) (string, error) {
	target := installedPath(home)
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	mine, err := os.ReadFile(self)
	if err != nil {
		return "", err
	}
	if installed, err := os.ReadFile(target); err == nil && bytes.Equal(installed, mine) {
		return target, nil
	}
	if err := os.MkdirAll(dataDir(home), 0o700); err != nil {
		return "", err
	}
	fresh, old := target+".new", target+".old"
	if err := os.WriteFile(fresh, mine, 0o755); err != nil {
		return "", err
	}
	if os.Rename(fresh, target) == nil {
		return target, nil
	}
	// Windows는 실행 중인 파일을 덮어쓰지 못하지만 이름은 바꿀 수 있다
	_ = os.Remove(old)
	if err := os.Rename(target, old); err != nil {
		return "", err
	}
	if err := os.Rename(fresh, target); err != nil {
		_ = os.Rename(old, target)
		return "", err
	}
	_ = os.Remove(old)
	return target, nil
}

// loginRequest는 브라우저에서 승인하기를 기다리는 로그인이다.
type loginRequest struct {
	state, verifier string
	opts            ApplyOptions
}

func randomText() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func newLoginRequest(opts ApplyOptions) loginRequest {
	return loginRequest{state: randomText(), verifier: randomText(), opts: opts}
}

// page는 직원이 로그인하고 승인할 콘솔 주소다. 승인하면 콘솔이 이 PC의 port로 코드를 돌려준다.
func (r loginRequest) page(console string, port int) string {
	device, err := os.Hostname()
	if err != nil || strings.TrimSpace(device) == "" {
		device = "이름 없는 PC"
	}
	sum := sha256.Sum256([]byte(r.verifier))
	return strings.TrimRight(console, "/") + "/?" + url.Values{
		"connect":   {strconv.Itoa(port)},
		"challenge": {base64.RawURLEncoding.EncodeToString(sum[:])},
		"state":     {r.state},
		"name":      {device},
	}.Encode()
}

// finishLogin은 코드를 로그인으로 바꾸고, 실제로 쓸 수 있는지 확인한 뒤 도구를 설정한다.
func finishLogin(ctx context.Context, home, console, code string, r loginRequest) (ApplyResult, error) {
	client := defaultHTTPClient()
	var got struct {
		LoginToken string    `json:"login_token"`
		ExpiresAt  time.Time `json:"expires_at"`
		Name       string    `json:"name"`
		Team       string    `json:"team"`
	}
	if err := callConsole(ctx, client, console, "/auth/tools/login", map[string]string{"code": code, "verifier": r.verifier}, &got); err != nil {
		return ApplyResult{}, err
	}
	fresh := savedLogin{Console: console, Name: got.Name, Team: got.Team, ExpiresAt: got.ExpiresAt, token: got.LoginToken}
	previous, previousErr := loadLogin(home)

	res, err := applyLogin(ctx, client, home, fresh, r.opts)
	if err != nil {
		_ = requestLogout(ctx, client, fresh)
		if previousErr == nil {
			_ = saveLogin(home, previous)
		} else {
			_ = os.Remove(loginPath(home))
		}
		return res, err
	}
	if previousErr == nil {
		_ = requestLogout(ctx, client, previous) // 같은 PC의 옛 로그인이 쌓이지 않게 한다
	}
	return res, nil
}

func applyLogin(ctx context.Context, client *http.Client, home string, l savedLogin, opts ApplyOptions) (ApplyResult, error) {
	tool := toolClaude
	if !opts.EnableClaude {
		tool = toolCodex
	}
	token, err := requestToken(ctx, client, l, tool)
	if err != nil {
		return ApplyResult{}, err
	}
	if _, err := VerifyKey(ctx, client, opts.GatewayURL, token); err != nil {
		return ApplyResult{}, err
	}
	program, err := installSelf(home)
	if err != nil {
		return ApplyResult{}, fmt.Errorf("프로그램을 설치하지 못했습니다: %w", err)
	}
	if err := saveLogin(home, l); err != nil {
		return ApplyResult{}, err
	}
	return applyTools(home, opts, credential{program: program})
}

// credential은 도구가 Prism에 자신을 밝히는 방법이다. program이 있으면 로그인, 없으면 Prism 키를 쓴다.
type credential struct {
	key     string
	program string
}

// claudeHelper는 Claude Code의 apiKeyHelper에 적을 명령이다. 셸이 실행하므로 따옴표로 감싼다.
func claudeHelper(program string) string {
	if runtime.GOOS == "windows" {
		return `"` + filepath.ToSlash(program) + `" token ` + toolClaude
	}
	return "'" + strings.ReplaceAll(program, "'", `'\''`) + "' token " + toolClaude
}

func isPrismHelper(value any) bool {
	text, _ := value.(string)
	return strings.Contains(text, "prism-setup") && strings.HasSuffix(text, " token "+toolClaude)
}

// envNote는 설정 파일보다 먼저 쓰이는 환경 변수가 있으면 알려준다.
func envNote() string {
	var found []string
	for _, name := range []string{"ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"} {
		if os.Getenv(name) != "" {
			found = append(found, name)
		}
	}
	if len(found) == 0 {
		return ""
	}
	return "이 PC의 환경 변수 " + strings.Join(found, ", ") + "이(가) 있으면 Claude Code가 로그인보다 먼저 씁니다. 지운 뒤 터미널을 다시 열어 주세요."
}
