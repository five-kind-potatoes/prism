package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// startNativeGateway는 /v1/messages, /v1/messages/count_tokens, /v1/responses가 모두 열린 테스트 게이트웨이를 켠다.
func startNativeGateway(t *testing.T, llm http.HandlerFunc, callerFn func() caller, change ...func(*gateway)) (baseURL string, logs chan requestLog) {
	t.Helper()
	upstream := httptest.NewServer(llm)
	logs = make(chan requestLog, 10)
	g := &gateway{
		providers: map[string]provider{
			"fake":        {BaseURL: upstream.URL + "/v1", NeedsKey: true, Adapter: defaultOpenAIAdapter},
			"fake-claude": {BaseURL: upstream.URL + "/v1", NeedsKey: true, Adapter: defaultClaudeAdapter},
		},
		client: upstream.Client(),
		findModel: func(_ context.Context, alias string) (model, error) {
			switch alias {
			case "prism-smart", "prism-claude":
				return model{
					Provider: "fake-claude", Name: "claude-sonnet-4-6",
					Price: price{Input: 3, CachedInput: 0.3, CacheWrite: 3.75, Output: 15},
				}, nil
			case "prism-claude-haiku":
				return model{
					Provider: "fake-claude", Name: "claude-haiku-4-5",
					Price: price{Input: 1, CachedInput: 0.1, CacheWrite: 1.25, Output: 5},
				}, nil
			case "prism-fast", "prism-codex":
				return model{
					Provider: "fake", Name: "gpt-5.4",
					Price: price{Input: 2, CachedInput: 0.5, CacheWrite: 2, Output: 8},
				}, nil
			case "prism-codex-mini":
				return model{
					Provider: "fake", Name: "gpt-5.4-mini",
					Price: price{Input: 0.4, CachedInput: 0.1, CacheWrite: 0.4, Output: 1.6},
				}, nil
			default:
				return model{}, errModelNotFound
			}
		},
		findKey: func(_ context.Context, provider string) (string, error) {
			return map[string]string{"fake": "real-openai-key", "fake-claude": "real-anthropic-key"}[provider], nil
		},
		findFallbacks: func(context.Context, string, string) ([]model, error) { return nil, nil },
		check:         func(_ context.Context, req *chatRequest) (*mask, error) { return maskRequest(req, defaultGuards) },
		limits:        noLimits{},
		budget:        &memBudget{logs: logs},
		save:          func(_ context.Context, e requestLog) error { logs <- e; return nil },
		timeout:       2 * time.Second,

		firstTokenLimit: 2 * time.Second,
		answerLimit:     2 * time.Second,
		retryWaits:      []time.Duration{time.Millisecond},
	}
	for _, c := range change {
		c(g)
	}
	find := func(context.Context, []byte) (caller, error) {
		if callerFn != nil {
			return callerFn(), nil
		}
		return caller{KeyID: 1, TeamID: 2, Team: "개발팀", Service: "노도현-ClaudeCode"}, nil
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/messages", requireKey(find, g.messages))
	mux.HandleFunc("POST /v1/messages/count_tokens", requireKey(find, g.countTokens))
	mux.HandleFunc("POST /v1/responses", requireKey(find, g.responses))
	server := httptest.NewServer(mux)
	t.Cleanup(func() { server.Close(); upstream.Close() })
	return server.URL, logs
}

func TestMessagesNonStreamAndHeaders(t *testing.T) {
	var gotPath, gotQuery, gotAPIKey, gotVersion, gotBeta string
	var gotBody map[string]any
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotQuery = r.URL.RawQuery
		gotAPIKey = r.Header.Get("x-api-key")
		gotVersion = r.Header.Get("anthropic-version")
		gotBeta = r.Header.Get("anthropic-beta")
		json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{
			"id":"msg_123","type":"message","role":"assistant","model":"claude-sonnet-4-6",
			"content":[{"type":"text","text":"안녕하세요"}],
			"stop_reason":"end_turn",
			"usage":{"input_tokens":100,"cache_read_input_tokens":200,"cache_creation_input_tokens":50,"output_tokens":40}
		}`)
	}, nil)

	req, _ := http.NewRequest("POST", baseURL+"/v1/messages?beta=true", strings.NewReader(`{
		"model":"prism-auto",
		"max_tokens":1024,
		"messages":[{"role":"user","content":"코드 리뷰해줘"}]
	}`))
	req.Header.Set("x-api-key", "prism-virtual-key")
	req.Header.Set("anthropic-version", "2023-06-01")
	req.Header.Set("anthropic-beta", "prompt-caching-2024-07-31")
	req.Header.Set("User-Agent", "claude-cli/2.1.0")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "안녕하세요") {
		t.Fatalf("응답 = %d %s", resp.StatusCode, body)
	}
	if gotPath != "/v1/messages" || gotQuery != "beta=true" || gotAPIKey != "real-anthropic-key" || gotVersion != "2023-06-01" || gotBeta != "prompt-caching-2024-07-31" {
		t.Errorf("공급사 요청 헤더/경로 불일치: path=%q query=%q key=%q ver=%q beta=%q", gotPath, gotQuery, gotAPIKey, gotVersion, gotBeta)
	}
	if gotBody["model"] != "claude-sonnet-4-6" {
		t.Errorf("치환된 모델명 = %v", gotBody["model"])
	}

	e := nextLog(t, logs)
	if e.Status != 200 || e.Requested != "prism-auto" || e.Alias != "prism-smart" || e.Model.Name != "claude-sonnet-4-6" || e.Prism.Task != "claude-code" {
		t.Errorf("로그 메타데이터 불일치: %+v", e)
	}
	if e.Usage == nil || e.Usage.PromptTokens != 350 || e.Usage.CompletionTokens != 40 ||
		e.Usage.PromptTokensDetails.CachedTokens != 200 || e.Usage.PromptTokensDetails.CacheWriteTokens != 50 {
		t.Errorf("캐시 포함 사용량 불일치: %+v", e.Usage)
	}
}

func TestMessagesStreamMaskRestoreAndUsage(t *testing.T) {
	var upstreamSaw string
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		upstreamSaw = string(raw)
		w.Header().Set("Content-Type", "text/event-stream")
		send := func(name, data string) {
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", name, data)
			w.(http.Flusher).Flush()
		}
		send("message_start", `{"type":"message_start","message":{"id":"msg_s1","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[],"usage":{"input_tokens":120,"cache_read_input_tokens":30,"output_tokens":1}}}`)
		send("content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`)
		// 이름표 [전화번호_1]이 여러 조각으로 나뉘어 와도 원문으로 복원되어야 한다
		send("content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"연락처는 [전"}}`)
		send("content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"화번호_1] 입니다"}}`)
		send("content_block_stop", `{"type":"content_block_stop","index":0}`)
		send("content_block_start", `{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"Bash","input":{}}}`)
		send("content_block_delta", `{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"phone\":\"[전화"}}`)
		send("content_block_delta", `{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"번호_1]\"}"}}`)
		send("content_block_stop", `{"type":"content_block_stop","index":1}`)
		send("message_delta", `{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":55}}`)
		send("message_stop", `{"type":"message_stop"}`)
	}, nil)

	req, _ := http.NewRequest("POST", baseURL+"/v1/messages", strings.NewReader(`{
		"model":"prism-auto",
		"max_tokens":512,
		"stream":true,
		"messages":[{"role":"user","content":"담당자 전화번호 010-1234-5678로 확인해줘"}]
	}`))
	req.Header.Set("Authorization", "Bearer prism-virtual-key")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	streamBody, _ := io.ReadAll(resp.Body)
	got := string(streamBody)

	if strings.Contains(upstreamSaw, "010-1234-5678") || !strings.Contains(upstreamSaw, "[전화번호_1]") {
		t.Fatalf("공급사에 전화번호가 마스킹되지 않음: %s", upstreamSaw)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("상태 코드 = %d, body = %s", resp.StatusCode, got)
	}
	if strings.Contains(got, "[전화번호_1]") {
		t.Fatalf("스트리밍 응답에 이름표가 남음: %s", got)
	}
	if strings.Count(got, "010-1234-5678") < 2 {
		t.Fatalf("텍스트와 도구 인자 모두에 전화번호가 복원되지 않음: %s", got)
	}
	if !strings.Contains(got, "event: message_stop") {
		t.Fatalf("Anthropic SSE 종료 이벤트 누락: %s", got)
	}

	e := nextLog(t, logs)
	if e.Status != 200 || !e.Stream || e.FirstTokenMS == nil || e.PersonalInfo["전화번호"] != 1 {
		t.Errorf("스트림 로그 불일치: %+v", e)
	}
	if e.Usage == nil || e.Usage.PromptTokens != 150 || e.Usage.CompletionTokens != 55 {
		t.Errorf("스트림 사용량 불일치: %+v", e.Usage)
	}
}

func TestMessagesSecurityAndValidation(t *testing.T) {
	calledUpstream := false
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		calledUpstream = true
		w.WriteHeader(200)
	}, nil)

	// 1. 기존 고정 별칭(prism-smart 등)으로 들어와도 400으로 끊지 않고 prism-auto로 무중단 라우팅한다
	req1, _ := http.NewRequest("POST", baseURL+"/v1/messages", strings.NewReader(`{
		"model":"prism-smart","max_tokens":100,"messages":[{"role":"user","content":"안녕"}]
	}`))
	req1.Header.Set("x-api-key", "prism-key")
	resp1, _ := http.DefaultClient.Do(req1)
	resp1.Body.Close()
	if resp1.Header.Get("X-Prism-Routed-Alias") != "prism-smart" {
		t.Errorf("기존 고정 별칭이 Auto Router로 라우팅되지 않음: status=%d header=%q", resp1.StatusCode, resp1.Header.Get("X-Prism-Routed-Alias"))
	}
	e1 := nextLog(t, logs)
	if e1.Requested != "prism-auto" {
		t.Errorf("기존 고정 별칭 요청이 prism-auto로 기록되지 않음: %+v", e1)
	}

	// 2. count_tokens도 기존 고정 별칭을 400으로 막지 않고 prism-auto로 라우팅한다
	req2, _ := http.NewRequest("POST", baseURL+"/v1/messages/count_tokens", strings.NewReader(`{
		"model":"prism-smart","messages":[{"role":"user","content":"안녕"}]
	}`))
	req2.Header.Set("x-api-key", "prism-key")
	resp2, _ := http.DefaultClient.Do(req2)
	resp2.Body.Close()
	if resp2.StatusCode == 400 {
		t.Errorf("count_tokens가 기존 고정 별칭을 400으로 차단함: %d", resp2.StatusCode)
	}

	// 3. 실제 API 키가 담긴 요청은 공급사 호출 전 차단(400) + 로그 기록
	calledUpstream = false
	req3, _ := http.NewRequest("POST", baseURL+"/v1/messages", strings.NewReader(`{
		"model":"prism-auto","max_tokens":100,"messages":[{"role":"user","content":"AWS 키 AKIAIOSFODNN7EXAMPLE 확인해줘"}]
	}`))
	req3.Header.Set("x-api-key", "prism-key")
	resp3, _ := http.DefaultClient.Do(req3)
	b3, _ := io.ReadAll(resp3.Body)
	resp3.Body.Close()
	if resp3.StatusCode != 400 || !strings.Contains(string(b3), `"type":"error"`) {
		t.Errorf("민감정보 차단 응답 = %d %s", resp3.StatusCode, b3)
	}
	if calledUpstream {
		t.Error("차단된 요청이 공급사까지 전달됐다")
	}
	e := nextLog(t, logs)
	if e.ErrorCode != "personal_info_blocked" || len(e.PersonalInfo) == 0 {
		t.Errorf("차단 로그 불일치: %+v", e)
	}
}

func TestMessagesBudgetExceededAnthropicError(t *testing.T) {
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		t.Error("예산 초과 요청이 공급사까지 전달됐다")
	}, func() caller {
		return caller{KeyID: 1, TeamID: 2, Limits: limits{Budget: 1, OnLimit: onLimitBlock}}
	})

	req, _ := http.NewRequest("POST", baseURL+"/v1/messages", strings.NewReader(`{
		"model":"prism-auto","max_tokens":1000,"messages":[{"role":"user","content":"코드 짜줘"}]
	}`))
	req.Header.Set("x-api-key", "prism-key")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusPaymentRequired || !strings.Contains(string(body), `"rate_limit_error"`) {
		t.Fatalf("예산 초과 응답 = %d %s", resp.StatusCode, body)
	}
	e := nextLog(t, logs)
	if e.ErrorCode != "budget_exceeded" {
		t.Errorf("예산 초과 로그 = %+v", e)
	}
}

// 서비스 한도만 넘은 장부
type overService struct{ memBudget }

func (*overService) reserve(context.Context, *requestLog, money, money) (*hold, error) {
	return nil, errOverService
}

func TestMessagesServiceLimitAnthropicError(t *testing.T) {
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		t.Error("서비스 한도를 넘은 요청이 공급사까지 전달됐다")
	}, nil, func(g *gateway) { g.budget = &overService{} })

	req, _ := http.NewRequest("POST", baseURL+"/v1/messages", strings.NewReader(`{
		"model":"prism-auto","max_tokens":1000,"messages":[{"role":"user","content":"코드 짜줘"}]
	}`))
	req.Header.Set("x-api-key", "prism-key")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusPaymentRequired || !strings.Contains(string(body), `"rate_limit_error"`) {
		t.Fatalf("서비스 한도 초과 응답 = %d %s", resp.StatusCode, body)
	}
	if e := nextLog(t, logs); e.ErrorCode != "service_limit_exceeded" {
		t.Errorf("서비스 한도 초과 로그 = %+v", e)
	}
}

func TestMessagesCountTokens(t *testing.T) {
	var gotPath, gotModel string
	baseURL, _ := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		var body map[string]any
		json.NewDecoder(r.Body).Decode(&body)
		gotModel, _ = body["model"].(string)
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"input_tokens":42}`)
	}, nil)

	req, _ := http.NewRequest("POST", baseURL+"/v1/messages/count_tokens", strings.NewReader(`{
		"model":"prism-auto","messages":[{"role":"user","content":"hello"}]
	}`))
	req.Header.Set("x-api-key", "prism-key")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 || !strings.Contains(string(body), `"input_tokens":42`) {
		t.Fatalf("count_tokens 응답 = %d %s", resp.StatusCode, body)
	}
	if gotPath != "/v1/messages/count_tokens" || gotModel != "claude-sonnet-4-6" {
		t.Errorf("count_tokens 전달 불일치: path=%q model=%q", gotPath, gotModel)
	}
}

func TestMessagesLongThinkingResetsIdleTimer(t *testing.T) {
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		send := func(name, data string) {
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", name, data)
			w.(http.Flusher).Flush()
		}
		send("message_start", `{"type":"message_start","message":{"id":"msg_think","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[],"usage":{"input_tokens":80,"output_tokens":1}}}`)
		send("content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}`)
		// firstTokenLimit(60ms)과 answerLimit(90ms)을 합쳐 넘기는 동안(총 ~200ms) ping과 빈 thinking 신호만 보낸다.
		for i := 0; i < 5; i++ {
			time.Sleep(40 * time.Millisecond)
			if i%2 == 0 {
				send("ping", `{"type":"ping"}`)
			} else {
				send("content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":""}}`)
			}
		}
		send("content_block_stop", `{"type":"content_block_stop","index":0}`)
		send("content_block_start", `{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}`)
		send("content_block_delta", `{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"오래 생각한 답"}}`)
		send("content_block_stop", `{"type":"content_block_stop","index":1}`)
		send("message_delta", `{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":45}}`)
		send("message_stop", `{"type":"message_stop"}`)
	}, nil, func(g *gateway) {
		g.firstTokenLimit = 60 * time.Millisecond
		g.answerLimit = 90 * time.Millisecond
		g.timeout = 2 * time.Second
	})

	req, _ := http.NewRequest("POST", baseURL+"/v1/messages", strings.NewReader(`{
		"model":"prism-auto","max_tokens":512,"stream":true,"messages":[{"role":"user","content":"어려운 문제"}]
	}`))
	req.Header.Set("x-api-key", "prism-key")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "오래 생각한 답") {
		t.Fatalf("긴 생각 응답이 끊김: status=%d body=%s", resp.StatusCode, body)
	}
	e := nextLog(t, logs)
	if e.Status != 200 || e.ErrorCode != "" || e.Usage == nil || e.Usage.CompletionTokens != 45 {
		t.Errorf("긴 생각 로그 불일치: %+v", e)
	}
}

func TestMessagesClientStopMidStreamDoesNotBillOneToken(t *testing.T) {
	firstChunkSent := make(chan struct{})
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		send := func(name, data string) {
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", name, data)
			w.(http.Flusher).Flush()
		}
		send("message_start", `{"type":"message_start","message":{"id":"msg_stop","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[],"usage":{"input_tokens":100,"output_tokens":1}}}`)
		send("content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`)
		send("content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"첫 조각"}}`)
		close(firstChunkSent)
		// 클라이언트가 중간에 끊을 때까지 message_delta를 보내지 않고 대기한다
		<-r.Context().Done()
	}, nil)

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "POST", baseURL+"/v1/messages", strings.NewReader(`{
		"model":"prism-auto","max_tokens":1000,"stream":true,"messages":[{"role":"user","content":"길게 써줘"}]
	}`))
	req.Header.Set("x-api-key", "prism-key")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	<-firstChunkSent
	buf := make([]byte, 256)
	_, _ = resp.Body.Read(buf)
	cancel()
	resp.Body.Close()

	e := nextLog(t, logs)
	if e.Usage != nil {
		t.Fatalf("message_delta 없이 중단된 스트림이 임시 사용량(%+v)으로 기록됐다", e.Usage)
	}
	if e.Budget == nil || *e.Budget <= 0 {
		t.Fatalf("중간 중단 시 보수적 예산 차감이 누락됐다: %+v", e)
	}
	// 1토큰 가격(100*3 + 1*15 = 315 / 1e6 = 0.000315$)보다 훨씬 큰 최대 예상 비용으로 정산돼야 한다
	oneTokenCost := model{Price: price{Input: 3, Output: 15}}.Price.cost(usage{PromptTokens: 100, CompletionTokens: 1})
	if *e.Budget <= oneTokenCost {
		t.Errorf("중간 중단 예산(%s)이 1토큰 비용(%s) 이하로 적게 빠졌다", e.Budget.String(), oneTokenCost.String())
	}
}

func TestMessagesFallbackAfterPingOverloadedError(t *testing.T) {
	var seenModels []string
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		json.NewDecoder(r.Body).Decode(&body)
		m, _ := body["model"].(string)
		seenModels = append(seenModels, m)

		w.Header().Set("Content-Type", "text/event-stream")
		send := func(name, data string) {
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", name, data)
			w.(http.Flusher).Flush()
		}
		if m == "claude-sonnet-4-6" {
			// 첫 모델은 ping과 빈 thinking 뒤에 overloaded_error를 낸다 -> 스트림이 아직 안 열렸으므로 대체 모델로 넘어가야 한다
			send("message_start", `{"type":"message_start","message":{"id":"msg_err","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[],"usage":{"input_tokens":50,"output_tokens":1}}}`)
			send("ping", `{"type":"ping"}`)
			send("content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}`)
			send("content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":""}}`)
			send("error", `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`)
			return
		}
		send("message_start", `{"type":"message_start","message":{"id":"msg_fb","type":"message","role":"assistant","model":"claude-haiku-4-5","content":[],"usage":{"input_tokens":50,"output_tokens":1}}}`)
		send("content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`)
		send("content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"대체 모델 답변"}}`)
		send("content_block_stop", `{"type":"content_block_stop","index":0}`)
		send("message_delta", `{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}`)
		send("message_stop", `{"type":"message_stop"}`)
	}, nil, func(g *gateway) {
		g.findFallbacks = func(context.Context, string, string) ([]model, error) {
			return []model{{
				Provider: "fake-claude", Name: "claude-haiku-4-5",
				Price: price{Input: 1, CachedInput: 0.1, CacheWrite: 1.25, Output: 5},
			}}, nil
		}
	})

	req, _ := http.NewRequest("POST", baseURL+"/v1/messages", strings.NewReader(`{
		"model":"prism-auto","max_tokens":512,"stream":true,"messages":[{"role":"user","content":"안녕"}]
	}`))
	req.Header.Set("x-api-key", "prism-key")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "대체 모델 답변") {
		t.Fatalf("ping 뒤 오류에서 대체 모델로 넘어가지 못함: status=%d models=%v body=%s", resp.StatusCode, seenModels, body)
	}
	e := nextLog(t, logs)
	if e.Status != 200 || e.Model.Name != "claude-haiku-4-5" || e.Attempts != 2 {
		t.Errorf("폴백 로그 불일치: %+v", e)
	}
}

func TestRestrictedKeyAllowedAliasesWithoutPrismAuto(t *testing.T) {
	// 1. prism-auto 없이 prism-claude만 허용된 제한 키는 403으로 막히지 않고 prism-claude로 정상 동작해야 한다
	var gotModels []string
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		json.NewDecoder(r.Body).Decode(&body)
		m, _ := body["model"].(string)
		gotModels = append(gotModels, m)
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/count_tokens") {
			io.WriteString(w, `{"input_tokens":12}`)
			return
		}
		io.WriteString(w, `{"id":"msg_r","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[{"type":"text","text":"허용 별칭 응답"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":5}}`)
	}, func() caller {
		return caller{KeyID: 1, TeamID: 2, Aliases: []string{"prism-claude"}}
	})

	req1, _ := http.NewRequest("POST", baseURL+"/v1/messages", strings.NewReader(`{
		"model":"prism-claude","max_tokens":100,"messages":[{"role":"user","content":"안녕"}]
	}`))
	req1.Header.Set("x-api-key", "prism-key")
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	b1, _ := io.ReadAll(resp1.Body)
	resp1.Body.Close()
	if resp1.StatusCode != 200 || !strings.Contains(string(b1), "허용 별칭 응답") {
		t.Fatalf("제한 키(/v1/messages)가 403 등으로 실패함: %d %s", resp1.StatusCode, b1)
	}
	if e := nextLog(t, logs); e.Alias != "prism-claude" || e.Requested != "" {
		t.Errorf("제한 키 로그 불일치: %+v", e)
	}

	// count_tokens도 동일하게 통과해야 한다
	req2, _ := http.NewRequest("POST", baseURL+"/v1/messages/count_tokens", strings.NewReader(`{
		"model":"prism-claude","messages":[{"role":"user","content":"안녕"}]
	}`))
	req2.Header.Set("x-api-key", "prism-key")
	resp2, _ := http.DefaultClient.Do(req2)
	resp2.Body.Close()
	if resp2.StatusCode != 200 {
		t.Fatalf("제한 키(count_tokens) 응답 = %d", resp2.StatusCode)
	}

	// 2. prism-auto + prism-fast만 허용된 키에서 라우터가 prism-smart를 고르면 허용된 prism-fast로 폴백해야 한다
	baseURL2, logs2 := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"id":"chatcmpl-f","model":"gpt-5.4","choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":"폴백 통과"}}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}`)
	}, func() caller {
		return caller{KeyID: 2, TeamID: 2, Aliases: []string{"prism-auto", "prism-fast"}}
	}, func(g *gateway) {
		g.pickAlias = func(context.Context, chatRequest) routeDecision {
			return routeDecision{Alias: "prism-smart", Difficulty: "hard", Reason: "tool_use"}
		}
	})

	req3, _ := http.NewRequest("POST", baseURL2+"/v1/messages", strings.NewReader(`{
		"model":"prism-auto","max_tokens":100,"messages":[{"role":"user","content":"안녕"}]
	}`))
	req3.Header.Set("x-api-key", "prism-key")
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatal(err)
	}
	b3, _ := io.ReadAll(resp3.Body)
	resp3.Body.Close()
	if resp3.StatusCode != 200 || resp3.Header.Get("X-Prism-Routed-Alias") != "prism-fast" {
		t.Fatalf("허용 별칭 폴백 실패: status=%d header=%q body=%s", resp3.StatusCode, resp3.Header.Get("X-Prism-Routed-Alias"), b3)
	}
	if e := nextLog(t, logs2); e.Alias != "prism-fast" || e.Requested != "prism-auto" {
		t.Errorf("폴백 로그 불일치: %+v", e)
	}
}
