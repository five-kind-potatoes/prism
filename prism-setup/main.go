package main

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

//go:embed ui.html
var uiHTML string

// defaultGateway는 빌드 시 -ldflags "-X main.defaultGateway=https://..." 로 회사 주소를 미리 박아 둘 수 있다.
var defaultGateway = "http://localhost:8002"

func main() {
	gatewayFlag := flag.String("gateway", defaultGateway, "Prism Gateway 주소 (예: http://localhost:8002)")
	keyFlag := flag.String("key", "", "개인 Prism 가상 키")
	claudeAliasFlag := flag.String("claude-alias", "", "Claude Code용 모델 별칭 (비어 있으면 자동 선택)")
	codexAliasFlag := flag.String("codex-alias", "", "Codex CLI용 모델 별칭 (비어 있으면 자동 선택)")
	applyFlag := flag.Bool("apply", false, "GUI 없이 즉시 설정 적용 (MDM/자동화용)")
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
		if err := runDisconnect(home); err != nil {
			log.Fatalf("연결 해제 실패: %v", err)
		}
		fmt.Println("Claude Code와 Codex CLI의 Prism 연결을 해제했습니다.")
		return

	case *applyFlag:
		res, err := runApply(context.Background(), home, ApplyOptions{
			GatewayURL:   *gatewayFlag,
			APIKey:       *keyFlag,
			ClaudeAlias:  *claudeAliasFlag,
			CodexAlias:   *codexAliasFlag,
			EnableClaude: true,
			EnableCodex:  true,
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

	if err := runUI(home, *gatewayFlag, !*noOpenFlag); err != nil {
		log.Fatal(err)
	}
}

func runApply(ctx context.Context, home string, opts ApplyOptions) (ApplyResult, error) {
	if !opts.EnableClaude && !opts.EnableCodex {
		return ApplyResult{}, fmt.Errorf("Claude Code 또는 Codex CLI 중 하나 이상 선택해 주세요")
	}
	client := defaultHTTPClient()
	if _, err := VerifyKey(ctx, client, opts.GatewayURL, opts.APIKey); err != nil {
		return ApplyResult{}, err
	}

	claudeAliases, _ := FetchAliasesForProvider(ctx, client, opts.GatewayURL, opts.APIKey, "anthropic")
	codexAliases, _ := FetchAliasesForProvider(ctx, client, opts.GatewayURL, opts.APIKey, "openai")

	claudeAlias, codexAlias := strings.TrimSpace(opts.ClaudeAlias), strings.TrimSpace(opts.CodexAlias)
	if claudeAlias == "" {
		if len(claudeAliases) > 0 {
			claudeAlias, _ = PickDefaultAliases(claudeAliases)
		} else {
			all, _ := FetchAliases(ctx, client, opts.GatewayURL, opts.APIKey)
			claudeAlias, _ = PickDefaultAliases(all)
		}
	}
	if codexAlias == "" {
		if len(codexAliases) > 0 {
			_, codexAlias = PickDefaultAliases(codexAliases)
		} else {
			all, _ := FetchAliases(ctx, client, opts.GatewayURL, opts.APIKey)
			_, codexAlias = PickDefaultAliases(all)
		}
	}

	var res ApplyResult
	if opts.EnableClaude {
		if err := ApplyClaudeConfig(home, opts.GatewayURL, opts.APIKey, claudeAlias, claudeAliases); err != nil {
			return res, err
		}
		res.ClaudeUpdated = true
	}
	if opts.EnableCodex {
		if err := ApplyCodexConfig(home, opts.GatewayURL, opts.APIKey, codexAlias); err != nil {
			return res, err
		}
		res.CodexUpdated = true
	}
	res.Status = InspectStatus(home)
	return res, nil
}

func runDisconnect(home string) error {
	if err := DisconnectClaudeConfig(home); err != nil {
		return err
	}
	if err := DisconnectCodexConfig(home); err != nil {
		return err
	}
	_ = clearUserEnv("PRISM_API_KEY") // 이전 버전에서 등록했을 수 있는 환경변수도 정리한다
	return nil
}

func runUI(home, gatewayURL string, autoOpen bool) error {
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

	mux.HandleFunc("GET /api/status", requireToken(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, InspectStatus(home))
	}))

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
		aliases, _ := FetchAliases(r.Context(), client, req.GatewayURL, req.APIKey)
		claudeAliases, _ := FetchAliasesForProvider(r.Context(), client, req.GatewayURL, req.APIKey, "anthropic")
		codexAliases, _ := FetchAliasesForProvider(r.Context(), client, req.GatewayURL, req.APIKey, "openai")
		defClaude, _ := PickDefaultAliases(claudeAliases)
		if len(claudeAliases) == 0 {
			defClaude, _ = PickDefaultAliases(aliases)
		}
		_, defCodex := PickDefaultAliases(codexAliases)
		if len(codexAliases) == 0 {
			_, defCodex = PickDefaultAliases(aliases)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"team":                 info.Team,
			"service":              info.Service,
			"aliases":              aliases,
			"claude_aliases":       claudeAliases,
			"codex_aliases":        codexAliases,
			"default_claude_alias": defClaude,
			"default_codex_alias":  defCodex,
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
		if err := runDisconnect(home); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"status": InspectStatus(home)})
	}))

	mux.HandleFunc("POST /api/shutdown", requireToken(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "closing"})
		go func() {
			time.Sleep(150 * time.Millisecond)
			stop()
		}()
	}))

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	url := "http://" + ln.Addr().String()
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}

	fmt.Printf("Prism 설정 도구가 열렸습니다: %s\n", url)
	fmt.Println("브라우저가 자동으로 열리지 않으면 위 주소를 직접 열어 주세요. (종료: Ctrl+C)")
	if autoOpen {
		openBrowser(url)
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

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
