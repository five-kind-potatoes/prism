package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

//go:embed ui.html
var uiHTML string

// defaultGateway는 빌드 시 -ldflags "-X main.defaultGateway=https://..." 로 회사 주소를 미리 박아 둘 수 있다.
var defaultGateway = "http://localhost:8002"

// defaultConsole은 로그인할 콘솔 주소다. 게이트웨이 주소와 같은 방법으로 박아 둔다.
var defaultConsole = "http://localhost:3001"

func main() {
	// Claude Code와 Codex가 토큰을 받을 때 실행한다: prism-setup token claude_code
	if len(os.Args) == 3 && os.Args[1] == "token" {
		home, err := os.UserHomeDir()
		if err == nil {
			err = printToken(home, os.Args[2], os.Stdout)
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "%v (연결 프로그램: %s)\n", err, installedPath(home))
			os.Exit(1)
		}
		return
	}

	gatewayFlag := flag.String("gateway", defaultGateway, "Prism Gateway 주소 (예: http://localhost:8002)")
	consoleFlag := flag.String("console", defaultConsole, "로그인할 Prism 콘솔 주소 (예: http://localhost:3001)")
	keyFlag := flag.String("key", "", "개인 Prism 가상 키 (--apply와 함께 사용. 로그인으로 연결할 때는 필요 없음)")
	claudeAliasFlag := flag.String("claude-alias", "", "Claude Code용 모델 별칭 (비어 있으면 자동 선택)")
	codexAliasFlag := flag.String("codex-alias", "", "Codex CLI용 모델 별칭 (비어 있으면 자동 선택)")
	applyFlag := flag.Bool("apply", false, "GUI 없이 즉시 설정 적용 (MDM/자동화용)")
	mcpFlag := flag.Bool("mcp", true, "Claude Code / Codex에 Prism MCP 게이트웨이(/mcp)도 함께 등록")
	disconnectFlag := flag.Bool("disconnect", false, "GUI 없이 Prism 연결 해제 및 원복")
	statusFlag := flag.Bool("status", false, "현재 Claude Code / Codex 연결 상태 출력")
	noOpenFlag := flag.Bool("no-open", false, "설정 UI 브라우저를 자동으로 열지 않음")
	flag.Parse()

	home, err := os.UserHomeDir()
	if err != nil {
		log.Fatalf("사용자 홈 폴더를 찾지 못했습니다: %v", err)
	}

	switch {
	case *statusFlag:
		st := InspectStatus(home)
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(st)
		return

	case *disconnectFlag:
		note, err := runDisconnect(context.Background(), home)
		if err != nil {
			log.Fatalf("연결 해제 실패: %v", err)
		}
		fmt.Println("Claude Code와 Codex CLI의 Prism 연결을 해제했습니다.")
		if note != "" {
			fmt.Println(note)
		}
		return

	case *applyFlag:
		res, err := runApply(context.Background(), home, ApplyOptions{
			GatewayURL:   *gatewayFlag,
			APIKey:       *keyFlag,
			ClaudeAlias:  *claudeAliasFlag,
			CodexAlias:   *codexAliasFlag,
			EnableClaude: true,
			EnableCodex:  true,
			EnableMCP:    *mcpFlag,
		})
		if err != nil {
			log.Fatalf("설정 적용 실패: %v", err)
		}
		fmt.Println("Prism 연결 설정을 완료했습니다.")
		if res.EnvNote != "" {
			fmt.Println(res.EnvNote)
		}
		return
	}

	if err := runUI(home, *gatewayFlag, *consoleFlag, !*noOpenFlag); err != nil {
		log.Fatal(err)
	}
}

func runApply(ctx context.Context, home string, opts ApplyOptions) (ApplyResult, error) {
	if err := opts.check(); err != nil {
		return ApplyResult{}, err
	}
	client := defaultHTTPClient()
	if _, err := VerifyKey(ctx, client, opts.GatewayURL, opts.APIKey); err != nil {
		return ApplyResult{}, err
	}
	res, err := applyTools(home, opts, credential{key: opts.APIKey})
	if err == nil && !res.Status.ClaudeLogin && !res.Status.CodexLogin {
		dropLogin(ctx, home) // 두 도구가 모두 키를 쓰면 로그인은 필요 없다
	}
	return res, err
}

func (opts ApplyOptions) check() error {
	if !opts.EnableClaude && !opts.EnableCodex {
		return errors.New("Claude Code 또는 Codex CLI 중 하나 이상 선택해 주세요")
	}
	return nil
}

func applyTools(home string, opts ApplyOptions, cred credential) (ApplyResult, error) {
	// Claude Code와 Codex CLI는 항상 Auto Router(prism-auto)로 연결한다.
	const forcedAlias = "prism-auto"
	var res ApplyResult
	if opts.EnableClaude {
		if err := ApplyClaudeConfig(home, opts.GatewayURL, cred, forcedAlias, []string{forcedAlias}); err != nil {
			return res, err
		}
		if opts.EnableMCP && strings.TrimSpace(opts.APIKey) != "" {
			if err := ApplyClaudeMCPConfig(home, opts.GatewayURL, opts.APIKey); err != nil {
				return res, err
			}
		}
		res.ClaudeUpdated = true
		if cred.program != "" {
			res.EnvNote = envNote()
		}
	}
	if opts.EnableCodex {
		if err := ApplyCodexConfig(home, opts.GatewayURL, cred, forcedAlias); err != nil {
			return res, err
		}
		if opts.EnableMCP && strings.TrimSpace(opts.APIKey) != "" {
			if err := ApplyCodexMCPConfig(home, opts.GatewayURL, opts.APIKey); err != nil {
				return res, err
			}
		}
		res.CodexUpdated = true
	}
	res.Status = InspectStatus(home)
	return res, nil
}

func runDisconnect(ctx context.Context, home string) (note string, err error) {
	if err := DisconnectClaudeConfig(home); err != nil {
		return "", err
	}
	if err := DisconnectClaudeMCPConfig(home); err != nil {
		return "", err
	}
	if err := DisconnectCodexConfig(home); err != nil {
		return "", err
	}
	if err := DisconnectCodexMCPConfig(home); err != nil {
		return "", err
	}
	_ = clearUserEnv("PRISM_API_KEY") // 이전 버전에서 등록했을 수 있는 환경변수도 정리한다
	return dropLogin(ctx, home), nil
}

// uiStatus는 화면에 보일 상태다. Notice는 로그인을 마치고 돌아왔을 때 한 번만 보인다.
type uiStatus struct {
	ToolStatus
	Login  *savedLogin `json:"login"`
	Notice *notice     `json:"notice,omitempty"`
}

type notice struct {
	IsOK bool   `json:"is_ok"`
	Text string `json:"text"`
}

func inspectUI(home string) uiStatus {
	st := uiStatus{ToolStatus: InspectStatus(home)}
	if l, err := loadLogin(home); err == nil {
		l.Secret = ""
		st.Login = &l
	}
	return st
}

func runUI(home, gatewayURL, consoleURL string, autoOpen bool) error {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	port := ln.Addr().(*net.TCPAddr).Port

	tokenBytes := make([]byte, 16)
	_, _ = rand.Read(tokenBytes)
	token := hex.EncodeToString(tokenBytes)

	page := strings.ReplaceAll(uiHTML, "__SETUP_TOKEN__", token)
	page = strings.ReplaceAll(page, "__DEFAULT_GATEWAY__", normalizeGatewayURL(gatewayURL))

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	mux := http.NewServeMux()
	requireToken := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("X-Prism-Setup-Token") != token {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "유효하지 않은 요청입니다"})
				return
			}
			next(w, r)
		}
	}

	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(page))
	})

	var mu sync.Mutex // 아래 두 값을 지킨다
	var waiting *loginRequest
	var pending *notice

	mux.HandleFunc("GET /api/status", requireToken(func(w http.ResponseWriter, r *http.Request) {
		st := inspectUI(home)
		mu.Lock()
		st.Notice, pending = pending, nil
		mu.Unlock()
		writeJSON(w, http.StatusOK, st)
	}))

	// 콘솔의 승인 화면 주소를 만든다. 화면이 그 주소로 옮겨 가고, 승인하면 /callback으로 돌아온다
	mux.HandleFunc("POST /api/login", requireToken(func(w http.ResponseWriter, r *http.Request) {
		var opts ApplyOptions
		if err := json.NewDecoder(r.Body).Decode(&opts); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "요청 형식이 올바르지 않습니다"})
			return
		}
		if err := opts.check(); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		opts.GatewayURL = gatewayURL
		request := newLoginRequest(opts)
		mu.Lock()
		waiting = &request
		mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]string{"url": request.page(consoleURL, port)})
	}))

	mux.HandleFunc("GET /callback", func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		mu.Lock()
		request := waiting
		isMine := request != nil && subtle.ConstantTimeCompare([]byte(query.Get("state")), []byte(request.state)) == 1
		if isMine {
			waiting = nil // 한 번만 받는다
		}
		mu.Unlock()
		if isMine {
			result := finishNotice(r.Context(), home, consoleURL, query, *request)
			mu.Lock()
			pending = &result
			mu.Unlock()
		}
		http.Redirect(w, r, "/", http.StatusSeeOther) // 주소에서 코드를 지운다
	})

	mux.HandleFunc("POST /api/verify", requireToken(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			GatewayURL string `json:"gateway_url"`
			APIKey     string `json:"api_key"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "요청 형식이 올바르지 않습니다"})
			return
		}
		client := defaultHTTPClient()
		info, err := VerifyKey(r.Context(), client, req.GatewayURL, req.APIKey)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"team":                 info.Team,
			"service":              info.Service,
			"aliases":              []string{"prism-auto"},
			"claude_aliases":       []string{"prism-auto"},
			"codex_aliases":        []string{"prism-auto"},
			"default_claude_alias": "prism-auto",
			"default_codex_alias":  "prism-auto",
		})
	}))

	mux.HandleFunc("POST /api/apply", requireToken(func(w http.ResponseWriter, r *http.Request) {
		var opts ApplyOptions
		if err := json.NewDecoder(r.Body).Decode(&opts); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "요청 형식이 올바르지 않습니다"})
			return
		}
		// 끝단 사용자 UI에서는 모델 별칭을 임의로 바꿀 수 없고 관리자 콘솔이 할당한 별칭만 적용한다.
		opts.ClaudeAlias = ""
		opts.CodexAlias = ""
		res, err := runApply(r.Context(), home, opts)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, res)
	}))

	mux.HandleFunc("POST /api/disconnect", requireToken(func(w http.ResponseWriter, r *http.Request) {
		note, err := runDisconnect(r.Context(), home)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"status": inspectUI(home), "note": note})
	}))

	mux.HandleFunc("POST /api/shutdown", requireToken(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "closing"})
		go func() {
			time.Sleep(150 * time.Millisecond)
			stop()
		}()
	}))

	address := "http://" + ln.Addr().String()
	// 다른 이름으로 이 서버를 여는 사이트(DNS 바꿔치기)를 막는다
	onlyMine := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != ln.Addr().String() {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		mux.ServeHTTP(w, r)
	})
	server := &http.Server{Handler: onlyMine, ReadHeaderTimeout: 5 * time.Second}

	fmt.Printf("Prism 설정 도구가 열렸습니다: %s\n", address)
	fmt.Println("브라우저가 자동으로 열리지 않으면 위 주소를 직접 열어 주세요. (종료: Ctrl+C)")
	if autoOpen {
		openBrowser(address)
	}

	go func() {
		if err := server.Serve(ln); err != nil && err != http.ErrServerClosed {
			log.Printf("서버 오류: %v", err)
			stop()
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return server.Shutdown(shutdownCtx)
}

func finishNotice(ctx context.Context, home, console string, query url.Values, request loginRequest) notice {
	if query.Get("code") == "" {
		return notice{Text: "로그인을 취소했습니다."}
	}
	res, err := finishLogin(ctx, home, console, query.Get("code"), request)
	if err != nil {
		return notice{Text: err.Error()}
	}
	var tools []string
	if res.ClaudeUpdated {
		tools = append(tools, "Claude Code")
	}
	if res.CodexUpdated {
		tools = append(tools, "Codex CLI")
	}
	return notice{IsOK: true, Text: strings.TrimSpace(strings.Join(tools, ", ") + "를 연결했습니다. 새 터미널에서 평소처럼 실행하세요. " + res.EnvNote)}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
