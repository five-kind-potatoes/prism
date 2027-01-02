package main

import (
	"context"
	"crypto/cipher"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

func main() {
	// 종료 신호(SIGTERM, Ctrl+C)를 받으면 ctx가 취소된다
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()

	// 여기서는 주소 형식만 확인한다. 실제 연결은 /health/db, /health/redis에서 확인한다.
	db, err := pgxpool.New(context.Background(), os.Getenv("DATABASE_URL"))
	if err != nil {
		log.Fatal("DATABASE_URL 형식이 잘못되었습니다")
	}
	defer db.Close()

	redisURL := os.Getenv("REDIS_URL")
	if redisURL == "" {
		redisURL = "redis://localhost:6379"
	}
	redisOptions, err := redis.ParseURL(redisURL)
	if err != nil {
		log.Fatal("REDIS_URL 형식이 잘못되었습니다")
	}
	// 고장 났을 때 답변이 늦어지지 않도록 다시 시도하지 않는다. 그동안은 임시 한도를 쓴다
	redisOptions.MaxRetries, redisOptions.DialerRetries = -1, 1
	redisOptions.DialTimeout, redisOptions.ReadTimeout, redisOptions.WriteTimeout = sharedTimeout, sharedTimeout, sharedTimeout
	cache := redis.NewClient(redisOptions)
	defer cache.Close()

	mux := http.NewServeMux()

	// 서버가 켜져 있는지 확인한다. AWS의 health check가 이 주소로 접속한다.
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "service": "gateway-api"})
	})
	mux.HandleFunc("GET /health/db", check("DB", db.Ping))
	mux.HandleFunc("GET /health/redis", check("Redis", func(ctx context.Context) error {
		return cache.Ping(ctx).Err()
	}))

	// 여기부터는 Prism 키가 있어야 한다.
	var box cipher.AEAD
	if secret := os.Getenv("PROVIDER_KEY_SECRET"); secret != "" {
		if box, err = newBox(secret); err != nil {
			log.Fatal(err)
		}
	} else {
		log.Println("PROVIDER_KEY_SECRET이 없어 실제 LLM은 쓸 수 없습니다")
	}
	find := findCallerInDB(db)
	store := &shared{rdb: cache}
	limits, budget := newSharedLimits(store), newDBBudget(db)
	rules := loadRulesInDB(db, forQuestion)
	ask, score := newPeopleFinder(os.Getenv("PII_URL")), newQuestionScorer(os.Getenv("PII_URL"))
	if ask == nil {
		log.Println("PII_URL이 없어 이름, 주소, 기밀 질문은 검사하지 않습니다")
	}
	g := &gateway{
		providers:       knownProviders(),
		client:          newLLMClient(),
		findModel:       findModelInDB(db),
		listAliasInfos:  listAliasInfosInDB(db),
		findFallbacks:   findFallbacksInDB(db),
		findKey:         findProviderKeyInDB(db, box),
		policyAliases:   findPolicyAliasesInDB(db),
		check:           checkWith(rules, findExceptionsInDB(db), ask, score),
		pickAlias:       withSettings(newHTTPRouterFromEnv(), loadRouterSettingsInDB(db), defaultFastAlias, defaultSmartAlias),
		limits:          limits,
		budget:          budget,
		findEmployee:    findEmployeeInDB(db),
		save:            saveLogInDB(db),
		store:           store,
		box:             box,
		timeout:         maxRequestTime,
		firstTokenLimit: firstTokenLimit,
		answerLimit:     answerLimit,
		retryWaits:      retryWaits,
	}
	g.health = newHealth(store, g.probe)
	mcpGW := newMCPGateway(listMCPServersInDB(db, box), loadRulesInDB(db, forToolInput), loadRulesInDB(db, forResult), ask, score, saveMCPLogInDB(db))
	go limits.watch(ctx)
	go budget.watch(ctx)
	go g.health.watch(ctx)
	go watchUsage(ctx, db)
	mux.HandleFunc("GET /health/models", showModels(db, g.health))
	mux.HandleFunc("GET /v1/key", requireKey(find, requireActive(showKey)))
	mux.HandleFunc("GET /v1/models", requireKey(find, requireActive(g.withPolicy(showAliasesWithProviders(listAliasesInDB(db), listAliasInfosInDB(db))))))
	mux.HandleFunc("POST /v1/chat/completions", requireKey(find, g.chat))
	mux.HandleFunc("POST /v1/guardrails/try", requireKey(find, requireActive(tryGuardrails(ask, score))))
	mux.HandleFunc("POST /v1/messages", requireKey(find, g.messages))
	mux.HandleFunc("POST /v1/messages/count_tokens", requireKey(find, requireActive(g.withPolicy(g.countTokens))))
	mux.HandleFunc("POST /v1/responses", requireKey(find, g.responses))
	mux.HandleFunc("/mcp", requireKey(find, requireActive(mcpGW.handle)))

	server := &http.Server{Addr: ":8000", Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		log.Println("gateway-api 시작: 8000번 포트")
		if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()

	// 종료할 때는 새 요청을 받지 않고, 진행 중인 답변을 마친 뒤 끝낸다
	<-ctx.Done()
	log.Println("gateway-api 종료 중: 진행 중인 답변을 기다립니다")
	wait, cancel := context.WithTimeout(context.Background(), maxRequestTime)
	defer cancel()
	if err := server.Shutdown(wait); err != nil {
		log.Printf("답변을 다 마치지 못하고 종료합니다: %v", err)
	}
	mcpGW.saving.Wait() // 기밀 점수를 기다리는 MCP 기록까지 저장한다
}

// maxRequestTime은 요청 하나에 허용하는 최대 시간이다.
const maxRequestTime = 5 * time.Minute

// dialTimeout은 LLM 서버와 연결되기를 기다리는 시간이다. 답변을 기다리는 시간은 따로 있다.
const dialTimeout = 3 * time.Second

// knownProviders는 Prism이 연결할 수 있는 LLM 공급사다. 키는 DB에 암호화해 두고 요청마다 찾는다.
func knownProviders() map[string]provider {
	providers := map[string]provider{
		"openai":    {BaseURL: "https://api.openai.com/v1", NeedsKey: true, Adapter: defaultOpenAIAdapter},
		"anthropic": {BaseURL: "https://api.anthropic.com/v1", NeedsKey: true, Adapter: defaultClaudeAdapter},
		"gemini":    {BaseURL: "https://generativelanguage.googleapis.com/v1beta", NeedsKey: true, Adapter: defaultGeminiAdapter},
	}
	// 회사 서버에서 직접 실행하는 LLM(vLLM). 회사 안에서만 접속하므로 공급사 키가 없다
	if url := os.Getenv("LOCAL_LLM_URL"); url != "" {
		providers["local"] = provider{BaseURL: url, Local: true, Adapter: vllmAdapter}
	}
	if url := os.Getenv("FAKE_LLM_URL"); url != "" {
		providers["fake"] = provider{BaseURL: url, Adapter: defaultOpenAIAdapter}
		providers["fake-claude"] = provider{BaseURL: url, Adapter: defaultClaudeAdapter}
		providers["fake-gemini"] = provider{BaseURL: url, Adapter: defaultGeminiAdapter}
	}
	return providers
}

// newLLMClient는 LLM 공급사와의 연결을 여러 요청이 다시 쓰게 한다. 기본값은 공급사마다 2개뿐이다.
// 리다이렉트를 따라가면 공급사 키가 다른 주소로 유출될 수 있어 차단한다.
func newLLMClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConnsPerHost = 100
	// 꺼진 서버는 거절도 하지 않아 계속 기다리게 된다. 빨리 포기하고 대체 모델로 보낸다
	transport.DialContext = (&net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}).DialContext
	return &http.Client{
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// check는 3초 안에 연결되는지 확인하는 주소를 만든다.
func check(name string, ping func(context.Context) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		if err := ping(ctx); err != nil {
			log.Printf("%s 연결 실패: %v", name, err)
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"detail": name + "에 연결할 수 없습니다"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(body)
}
