package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestOpenAIAdapterOptions(t *testing.T) {
	req, err := parseChat([]byte(`{"model":"x","stream":true,"max_completion_tokens":512,"messages":[{"role":"user","content":"안녕"}]}`))
	if err != nil {
		t.Fatal(err)
	}

	// max_tokens만 받는 OpenAI 호환 공급사(로컬 모델·Grok 등)
	compat := openAIAdapter{maxTokensField: "max_tokens", noStreamUsage: true}
	out, _, _, err := compat.buildRequest("http://local.internal/v1", model{Provider: "local", Name: "qwen-32b"}, req, "")
	if err != nil {
		t.Fatal(err)
	}
	if out.URL.String() != "http://local.internal/v1/chat/completions" {
		t.Fatalf("URL = %s", out.URL.String())
	}
	if out.Header.Get("Authorization") != "" {
		t.Fatalf("키가 비어 있으면 Authorization 헤더가 없어야 함: %q", out.Header.Get("Authorization"))
	}
	raw, _ := io.ReadAll(out.Body)
	var body map[string]any
	if err := json.Unmarshal(raw, &body); err != nil {
		t.Fatal(err)
	}
	if body["max_tokens"] != float64(512) {
		t.Fatalf("max_tokens가 512로 변환되어야 함: %v", body["max_tokens"])
	}
	if _, exists := body["max_completion_tokens"]; exists {
		t.Fatalf("max_completion_tokens는 제거되어야 함: %v", body)
	}
	if _, exists := body["stream_options"]; exists {
		t.Fatalf("noStreamUsage=true면 stream_options를 보내지 않아야 함: %v", body)
	}
}

func TestCustomAdapterPlugsIntoGateway(t *testing.T) {
	// 제3 공급사 어댑터를 끼웠을 때 chat.go/call.go 수정 없이 그대로 동작하는지 검증한다
	customSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/custom/generate" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("X-Custom-Key") != "secret-3rd" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"reply": "세 번째 공급사 응답", "in": 7, "out": 11})
	}))
	defer customSrv.Close()

	url, logs := startGateway(t, nil, 5*time.Second, func(g *gateway) {
		g.providers["custom"] = provider{
			BaseURL:  customSrv.URL,
			NeedsKey: true,
			Adapter:  testCustomAdapter{},
		}
		g.findModel = func(_ context.Context, alias string) (model, error) {
			if alias == "prism-3rd" {
				return model{Provider: "custom", Name: "third-v1", Price: price{Input: 1, Output: 2}}, nil
			}
			return model{}, errModelNotFound
		}
		g.findKey = func(_ context.Context, p string) (string, error) {
			if p == "custom" {
				return "secret-3rd", nil
			}
			return "", errNoProviderKey
		}
	})

	resp := ask(t, t.Context(), url, `{"model":"prism-3rd","messages":[{"role":"user","content":"안녕"}]}`)
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("status=%d body=%s", resp.StatusCode, body)
	}
	var parsed struct {
		Choices []struct {
			Message struct{ Content string } `json:"message"`
		} `json:"choices"`
	}
	json.NewDecoder(resp.Body).Decode(&parsed)
	if len(parsed.Choices) != 1 || parsed.Choices[0].Message.Content != "세 번째 공급사 응답" {
		t.Fatalf("unexpected reply: %+v", parsed)
	}
	entry := nextLog(t, logs)
	if entry.Model.Provider != "custom" || entry.Usage == nil || entry.Usage.TotalTokens != 18 {
		t.Fatalf("unexpected log entry: %+v", entry)
	}
}

func TestCreditBalanceTooLowFallsBackToOtherModel(t *testing.T) {
	// Claude가 크레딧 소진 시 400을 주더라도 대체 모델(OpenAI)로 전환되어야 한다
	attempts := 0
	url, _ := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
		attempts++
		if strings.HasSuffix(r.URL.Path, "/messages") {
			w.WriteHeader(http.StatusBadRequest)
			w.Write([]byte(`{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}`))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"id":      "chatcmpl-fallback",
			"model":   "fake-model",
			"choices": []any{map[string]any{"index": 0, "message": map[string]any{"role": "assistant", "content": "대체 모델 답변"}, "finish_reason": "stop"}},
			"usage":   map[string]any{"prompt_tokens": 5, "completion_tokens": 5, "total_tokens": 10},
		})
	}, 5*time.Second, func(g *gateway) {
		g.findFallbacks = func(_ context.Context, alias, _ string) ([]model, error) {
			if alias == "claude" {
				return []model{{Provider: "fake", Name: "fake-model", Price: price{Input: 1, Output: 2}}}, nil
			}
			return nil, nil
		}
	})

	resp := ask(t, t.Context(), url, `{"model":"claude","messages":[{"role":"user","content":"안녕"}]}`)
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("크레딧 소진 400이 대체 모델로 전환되지 않음: status=%d body=%s", resp.StatusCode, body)
	}
	if attempts != 2 {
		t.Fatalf("Claude 실패 후 대체 모델 1회 호출(총 2회)이어야 함, 실제=%d", attempts)
	}
}

func TestLLMClientBlocksRedirect(t *testing.T) {
	redirected := false
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirected = true
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()

	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusFound)
	}))
	defer source.Close()

	client := newLLMClient()
	resp, err := client.Get(source.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if redirected || resp.StatusCode != http.StatusFound {
		t.Fatalf("리다이렉트를 따라가면 안 됨: redirected=%v status=%d", redirected, resp.StatusCode)
	}
}

type testCustomAdapter struct{}

func (testCustomAdapter) buildRequest(baseURL string, _ model, _ chatRequest, apiKey string) (*http.Request, int, []string, error) {
	body := []byte(`{"prompt":"hi"}`)
	req, err := http.NewRequest(http.MethodPost, baseURL+"/custom/generate", strings.NewReader(string(body)))
	if err != nil {
		return nil, 0, nil, err
	}
	req.Header.Set("X-Custom-Key", apiKey)
	return req, len(body), nil, nil
}

func (testCustomAdapter) readAnswer(raw []byte) ([]byte, *usage, error) {
	var in struct {
		Reply string `json:"reply"`
		In    int    `json:"in"`
		Out   int    `json:"out"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, nil, err
	}
	u := &usage{PromptTokens: in.In, CompletionTokens: in.Out, TotalTokens: in.In + in.Out}
	out, err := json.Marshal(object{
		"id":      "custom-1",
		"object":  "chat.completion",
		"model":   "third-v1",
		"choices": []object{{"index": 0, "message": object{"role": "assistant", "content": in.Reply}, "finish_reason": "stop"}},
		"usage":   u,
	})
	return out, u, err
}

func (testCustomAdapter) newStreamTranslator() func([]byte) ([][]byte, error) {
	return passThrough
}

func TestLocalLLM(t *testing.T) {
	var got struct {
		Path, Auth string
		Body       map[string]any
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.Path, got.Auth, got.Body = r.URL.Path, r.Header.Get("Authorization"), nil
		json.NewDecoder(r.Body).Decode(&got.Body)
		io.WriteString(w, `{"model":"gemma","choices":[{"message":{"content":"사내 답변"}}],"usage":{"prompt_tokens":3,"completion_tokens":2}}`)
	}))
	defer upstream.Close()

	t.Setenv("LOCAL_LLM_URL", "")
	if _, ok := knownProviders()["local"]; ok {
		t.Fatal("주소가 없으면 사내 LLM이 없어야 한다")
	}
	t.Setenv("LOCAL_LLM_URL", upstream.URL+"/v1")
	local := knownProviders()["local"]
	if !local.Local || local.NeedsKey {
		t.Fatalf("사내 LLM 설정 = %+v", local)
	}
	url, logs := startGateway(t, nil, time.Second, func(g *gateway) {
		g.providers = map[string]provider{"local": local}
		g.findModel = func(context.Context, string) (model, error) { return model{Provider: "local", Name: "gemma"}, nil }
	})

	for _, tt := range []struct {
		extra string
		want  any // vLLM이 받은 상한. 없으면 nil
	}{{``, nil}, {`"max_completion_tokens":50,`, float64(50)}} {
		resp := ask(t, context.Background(), url, `{`+tt.extra+`"model":"prism-local","messages":[{"role":"user","content":"안녕"}]}`)
		answer, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(answer), "사내 답변") {
			t.Fatalf("답변 = %d %s", resp.StatusCode, answer)
		}
		if got.Path != "/v1/chat/completions" || got.Auth != "" || got.Body["model"] != "gemma" || got.Body["max_completion_tokens"] != tt.want {
			t.Errorf("vLLM이 받은 요청 = %+v", got)
		}
		if e := nextLog(t, logs); e.Model.Provider != "local" || e.Usage == nil {
			t.Errorf("기록 = %+v", e)
		}
	}
}
