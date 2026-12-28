package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const question = `{"model":"prism-fake","messages":[{"role":"user","content":"안녕"}]}`
const streamQuestion = `{"model":"prism-fake","stream":true,"messages":[{"role":"user","content":"안녕"}]}`

// testModels는 테스트에서 DB 대신 쓰는 별칭이다.
var testModels = map[string]model{
	"claude":     {Provider: "fake-claude", Name: "claude-x"},
	"prism-fake": {Provider: "fake", Name: "fake-model", Price: price{Input: 1, CachedInput: 1, CacheWrite: 1, Output: 2}},
	"prism-fast": {Provider: "openai", Name: "gpt-6-luna", Price: price{
		Input: 0.10, CachedInput: 0.01, CacheWrite: 0.125, Output: 0.50,
		LongOver: 272_000, LongInput: 2, LongOutput: 1.5,
	}},
}

func findTestModel(_ context.Context, alias string) (model, error) {
	if alias == "db-down" {
		return model{}, errors.New("DB 장애")
	}
	m, ok := testModels[alias]
	if !ok {
		return model{}, errModelNotFound
	}
	return m, nil
}

// noLimits는 한도를 확인하지 않는다. 한도는 limits_test.go에서 따로 확인한다.
type noLimits struct{}

func (noLimits) reserve(_ context.Context, c caller, amount money, tokens int64, _ bool) (*hold, error) {
	return &hold{caller: c, Amount: amount, tokens: tokens}, nil
}
func (noLimits) extend(_ context.Context, h *hold, more money, _ bool) error {
	h.Amount += more
	return nil
}
func (noLimits) settle(context.Context, *hold, money, int64) {}

// startGateway는 정해진 대로 답하는 LLM에 연결된 Gateway를 켠다. 저장된 기록은 logs로 나온다.
func startGateway(t *testing.T, llm http.HandlerFunc, timeout time.Duration, change ...func(*gateway)) (url string, logs chan requestLog) {
	t.Helper()
	upstream := httptest.NewServer(llm)
	logs = make(chan requestLog, 10)
	g := &gateway{
		providers: map[string]provider{
			"fake":        {BaseURL: upstream.URL + "/v1", NeedsKey: true},
			"fake-claude": {BaseURL: upstream.URL + "/v1", NeedsKey: true, Claude: true},
		},
		client:    upstream.Client(),
		findModel: findTestModel,
		findKey: func(_ context.Context, provider string) (string, error) {
			return map[string]string{"fake": "provider-key", "fake-claude": "claude-key"}[provider], nil
		},
		findFallbacks: func(context.Context, string, string) ([]model, error) { return nil, nil },
		check:         maskRequest,
		limits:        noLimits{},
		save:          func(_ context.Context, e requestLog) error { logs <- e; return nil },
		timeout:       timeout,

		firstTokenLimit: timeout,
		answerLimit:     timeout,
		retryWaits:      []time.Duration{time.Millisecond, time.Millisecond},
	}
	for _, c := range change {
		c(g)
	}
	find := func(context.Context, []byte) (caller, error) { return caller{KeyID: 1, TeamID: 2}, nil }
	server := httptest.NewServer(requireKey(find, g.chat))
	t.Cleanup(func() { server.Close(); upstream.Close() })
	return server.URL, logs
}

func ask(t *testing.T, ctx context.Context, url, body string) *http.Response {
	t.Helper()
	r, _ := http.NewRequestWithContext(ctx, "POST", url, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer prism-key")
	resp, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

func nextLog(t *testing.T, logs chan requestLog) requestLog {
	t.Helper()
	select {
	case e := <-logs:
		return e
	case <-time.After(3 * time.Second):
		t.Fatal("기록이 저장되지 않았다")
		return requestLog{}
	}
}

func TestChatForwardsAndRecords(t *testing.T) {
	var got map[string]any
	var auth string
	url, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
		auth = r.Header.Get("Authorization")
		json.NewDecoder(r.Body).Decode(&got)
		io.WriteString(w, `{"choices":[{"message":{"content":"반가워요"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`)
	}, time.Second)

	resp := ask(t, t.Context(), url, `{"model":"prism-fake","temperature":0.5,"messages":[{"role":"user","content":"안녕"}],
		"prism":{"task":"연차 안내","prompt_version":"v3","references":[{"id":"rule-1","version":"2","text":"연차는 15일"}]}}`)
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "반가워요") {
		t.Fatalf("응답 = %d %s", resp.StatusCode, body)
	}
	if auth != "Bearer provider-key" {
		t.Errorf("공급사에 보낸 키 = %q", auth)
	}
	if got["model"] != "fake-model" || got["temperature"] != 0.5 || got["prism"] != nil {
		t.Errorf("공급사에 보낸 본문 = %v", got)
	}

	e := nextLog(t, logs)
	if e.ID != resp.Header.Get("X-Request-ID") || e.Caller.TeamID != 2 || e.Status != 200 || e.ErrorCode != "" ||
		e.Prism.Task != "연차 안내" || e.Prism.PromptVersion != "v3" || e.Usage == nil || e.Usage.PromptTokens != 10 {
		t.Errorf("기록 = %+v", e)
	}
}

func TestChatRejectsBadRequest(t *testing.T) {
	url, logs := startGateway(t, func(http.ResponseWriter, *http.Request) {
		t.Error("잘못된 요청이 LLM까지 전달됐다")
	}, time.Second)
	messages := `"messages":[{"role":"user","content":"안녕"}]`
	tests := []struct {
		name, body, code string
		status           int
	}{
		{"JSON이 아님", `안녕`, "invalid_request", 400},
		{"null", `null`, "invalid_request", 400},
		{"모델 없음", `{` + messages + `}`, "invalid_request", 400},
		{"메시지 없음", `{"model":"prism-fake","messages":[]}`, "invalid_request", 400},
		{"prism 항목 오타", `{"model":"prism-fake",` + messages + `,"prism":{"tsak":"a"}}`, "invalid_request", 400},
		{"DB에 저장할 수 없는 글자", `{"model":"prism-fake",` + messages + `,"prism":{"task":"a\u0000"}}`, "invalid_request", 400},
		{"없는 모델", `{"model":"unknown",` + messages + `}`, "model_not_found", 404},
		{"별칭 확인 실패", `{"model":"db-down",` + messages + `}`, "model_check_unavailable", 503},
		{"설정되지 않은 공급사", `{"model":"prism-fast",` + messages + `}`, "provider_not_configured", 503},
		{"너무 큰 요청", `{"model":"` + strings.Repeat("a", maxRequestBytes) + `"}`, "request_too_large", 413},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			resp := ask(t, t.Context(), url, tt.body)
			body, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != tt.status || !strings.Contains(string(body), tt.code) {
				t.Errorf("응답 = %d %s", resp.StatusCode, body)
			}
		})
	}
	if len(logs) != 0 {
		t.Errorf("LLM을 호출하지 않은 요청이 기록됐다")
	}
}

func TestChatProviderErrors(t *testing.T) {
	tests := []struct {
		name         string
		llmStatus    int
		llmBody      string
		wantStatus   int
		wantCode     string // 기록에 남는 오류
		wantInAnswer string
	}{
		{"공급사 키가 틀림", 401, `{"error":{"message":"bad key sk-secret"}}`, 502, "provider_error", "provider_error"},
		{"공급사 장애", 500, `oops`, 502, "provider_error", "provider_error"},
		{"공급사 한도 초과", 429, `{"error":{"message":"slow down"}}`, 429, "provider_rate_limited", "slow down"},
		{"잘못된 항목", 400, `{"error":{"message":"bad temperature"}}`, 400, "provider_rejected_request", "bad temperature"},
		{"JSON이 아닌 답변", 200, `<html>`, 502, "provider_invalid_response", "provider_invalid_response"},
	}
	for i := range 2 * len(tests) { // 같은 테스트를 두 공급사에서 실행한다
		tt, alias := tests[i/2], []string{"prism-fake", "claude"}[i%2]
		t.Run(tt.name+"/"+alias, func(t *testing.T) {
			url, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Retry-After", "7")
				w.WriteHeader(tt.llmStatus)
				io.WriteString(w, tt.llmBody)
			}, time.Second)
			resp := ask(t, t.Context(), url, strings.Replace(question, "prism-fake", alias, 1))
			body, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != tt.wantStatus || !strings.Contains(string(body), `"code":"`+tt.wantCode+`"`) || !strings.Contains(string(body), tt.wantInAnswer) || strings.Contains(string(body), "sk-secret") {
				t.Errorf("응답 = %d %s", resp.StatusCode, body)
			}
			if tt.llmStatus == 429 && resp.Header.Get("Retry-After") != "7" {
				t.Error("Retry-After가 전달되지 않았다")
			}
			if e := nextLog(t, logs); e.Status != tt.wantStatus || e.ErrorCode != tt.wantCode || e.Usage != nil {
				t.Errorf("기록 = %+v", e)
			}
		})
	}
}

func TestChatTimeout(t *testing.T) {
	url, logs := startGateway(t, func(_ http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		<-r.Context().Done()
	}, 50*time.Millisecond)
	if resp := ask(t, t.Context(), url, question); resp.StatusCode != 504 {
		t.Errorf("상태 코드 = %d", resp.StatusCode)
	}
	if e := nextLog(t, logs); e.ErrorCode != "provider_timeout" {
		t.Errorf("기록 = %+v", e)
	}
}

func sendChunk(w http.ResponseWriter, data string) {
	fmt.Fprintf(w, "data: %s\n\n", data)
	w.(http.Flusher).Flush()
}

const (
	textChunk  = `{"choices":[{"delta":{"content":"안녕"}}],"usage":null}`
	usageChunk = `{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}`
)

func TestStreamArrivesPieceByPiece(t *testing.T) {
	received := make(chan struct{})
	url, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), `"include_usage":true`) {
			t.Errorf("사용량을 요청하지 않았다: %s", body)
		}
		sendChunk(w, textChunk)
		select { // 서비스가 첫 조각을 받아야 다음 조각을 보낸다
		case <-received:
		case <-time.After(2 * time.Second):
			t.Error("첫 조각이 바로 전달되지 않았다")
		}
		sendChunk(w, usageChunk)
		sendChunk(w, "[DONE]")
	}, 5*time.Second)

	reader := bufio.NewReader(ask(t, t.Context(), url, streamQuestion).Body)
	first, _ := reader.ReadString('\n')
	if first != "data: "+textChunk+"\n" {
		t.Errorf("첫 조각 = %q", first)
	}
	close(received)
	rest, _ := io.ReadAll(reader)
	if strings.Contains(string(rest), "prompt_tokens") || !strings.HasSuffix(string(rest), "data: [DONE]\n\n") {
		t.Errorf("나머지 = %q", rest)
	}
	if e := nextLog(t, logs); !e.Stream || e.ErrorCode != "" || e.FirstTokenMS == nil || e.Usage == nil || e.Usage.CompletionTokens != 4 {
		t.Errorf("기록 = %+v", e)
	}
}

func TestStreamSendsUsageWhenAsked(t *testing.T) {
	url, _ := startGateway(t, func(w http.ResponseWriter, _ *http.Request) {
		sendChunk(w, usageChunk)
		sendChunk(w, "[DONE]")
	}, time.Second)
	body, _ := io.ReadAll(ask(t, t.Context(), url, strings.Replace(streamQuestion, `"stream":true`, `"stream":true,"stream_options":{"include_usage":true}`, 1)).Body)
	if !strings.Contains(string(body), "prompt_tokens") {
		t.Errorf("응답 = %s", body)
	}
}

func TestStreamInterrupted(t *testing.T) {
	url, logs := startGateway(t, func(w http.ResponseWriter, _ *http.Request) {
		sendChunk(w, textChunk)
		panic(http.ErrAbortHandler)
	}, time.Second)
	body, _ := io.ReadAll(ask(t, t.Context(), url, streamQuestion).Body)
	if !strings.Contains(string(body), "stream_interrupted") || strings.Contains(string(body), "[DONE]") {
		t.Errorf("응답 = %s", body)
	}
	if e := nextLog(t, logs); e.ErrorCode != "stream_interrupted" || e.Usage != nil {
		t.Errorf("기록 = %+v", e)
	}
}

func TestClientDisconnectStopsLLM(t *testing.T) {
	stopped := make(chan struct{})
	url, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		sendChunk(w, textChunk)
		<-r.Context().Done()
		close(stopped)
	}, 10*time.Second)
	ctx, cancel := context.WithCancel(t.Context())
	resp := ask(t, ctx, url, streamQuestion)
	bufio.NewReader(resp.Body).ReadString('\n')
	cancel()
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Error("서비스가 떠났는데 LLM 호출이 계속된다")
	}
	if e := nextLog(t, logs); e.ErrorCode != "client_disconnected" {
		t.Errorf("기록 = %+v", e)
	}
}

func TestCost(t *testing.T) {
	u := func(prompt, cached, written, completion int) (u usage) {
		u.PromptTokens, u.CompletionTokens = prompt, completion
		u.PromptTokensDetails.CachedTokens, u.PromptTokensDetails.CacheWriteTokens = cached, written
		return
	}
	p := testModels["prism-fast"].Price
	tests := []struct {
		name string
		u    usage
		want string
	}{
		{"기본", u(1000, 0, 0, 1000), "0.00060000"},
		{"캐시 사용", u(1000, 400, 100, 0), "0.00006650"}, // 500×0.1 + 400×0.01 + 100×0.125
		{"긴 입력 경계", u(272_000, 0, 0, 0), "0.02720000"},
		{"긴 입력", u(300_000, 0, 0, 1000), "0.06075000"}, // 0.03×2 + 0.0005×1.5
	}
	for _, tt := range tests {
		if got := p.cost(tt.u).String(); got != tt.want {
			t.Errorf("%s: 비용 = %s, 기대값 %s", tt.name, got, tt.want)
		}
	}
}
