package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

// TestMessagesBridgeToLocalVLLMAndGemini는 Claude Code(/v1/messages)가
// 사내 vLLM(local) 및 Gemini 공급사 모델과 비스트리밍·스트리밍·도구 호출·마스킹·count_tokens까지 동작하는지 검증한다.
func TestMessagesBridgeToLocalVLLMAndGemini(t *testing.T) {
	var gotVLLMPath string
	var gotVLLMBody map[string]any
	var gotGeminiPath, gotGeminiQuery, gotGeminiBody string
	var routeTarget string

	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/chat/completions":
			gotVLLMPath = r.URL.Path
			json.NewDecoder(r.Body).Decode(&gotVLLMBody)
			if gotVLLMBody["stream"] == true {
				w.Header().Set("Content-Type", "text/event-stream")
				flusher := w.(http.Flusher)
				chunks := []string{
					`{"id":"chatcmpl-local","model":"qwen-32b","choices":[{"index":0,"delta":{"role":"assistant","content":"번호는 [전화"},"finish_reason":null}]}`,
					`{"id":"chatcmpl-local","model":"qwen-32b","choices":[{"index":0,"delta":{"content":"번호_1] 입니다"},"finish_reason":null}]}`,
					`{"id":"chatcmpl-local","model":"qwen-32b","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"Bash","arguments":"{\"cmd\":"}}]},"finish_reason":null}]}`,
					`{"id":"chatcmpl-local","model":"qwen-32b","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"ls\"}"}}]},"finish_reason":"tool_calls"}]}`,
					`{"id":"chatcmpl-local","model":"qwen-32b","choices":[],"usage":{"prompt_tokens":90,"completion_tokens":35,"total_tokens":125}}`,
				}
				for _, ch := range chunks {
					io.WriteString(w, "data: "+ch+"\n\n")
					flusher.Flush()
				}
				io.WriteString(w, "data: [DONE]\n\n")
				flusher.Flush()
				return
			}
			writeJSON(w, http.StatusOK, object{
				"id": "chatcmpl-local-1", "model": "qwen-32b",
				"choices": []object{{
					"index": 0, "finish_reason": "stop",
					"message": object{"role": "assistant", "content": "사내 모델 응답: [전화번호_1]"},
				}},
				"usage": object{"prompt_tokens": 50, "completion_tokens": 20, "total_tokens": 70},
			})

		case strings.HasPrefix(r.URL.Path, "/v1/models/gemini-2.5-flash:"):
			gotGeminiPath, gotGeminiQuery = r.URL.Path, r.URL.RawQuery
			raw, _ := io.ReadAll(r.Body)
			gotGeminiBody = string(raw)
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			events := []string{
				`{"responseId":"resp-g1","modelVersion":"gemini-2.5-flash","candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"속생각"}]}}]}`,
				`{"responseId":"resp-g1","modelVersion":"gemini-2.5-flash","candidates":[{"content":{"role":"model","parts":[{"text":"제미나이 답변"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":40,"cachedContentTokenCount":10,"candidatesTokenCount":15,"thoughtsTokenCount":5,"totalTokenCount":60}}`,
			}
			for _, ev := range events {
				io.WriteString(w, "data: "+ev+"\n\n")
				flusher.Flush()
			}

		default:
			http.NotFound(w, r)
		}
	}, nil, func(g *gateway) {
		base := g.providers["fake"].BaseURL
		g.providers["local"] = provider{BaseURL: base, Local: true, Adapter: vllmAdapter}
		g.providers["gemini"] = provider{BaseURL: base, NeedsKey: true, Adapter: defaultGeminiAdapter}
		g.pickAlias = func(context.Context, chatRequest) routeDecision {
			return routeDecision{Alias: routeTarget, Difficulty: "easy", Reason: "embedding"}
		}
		origFind := g.findModel
		g.findModel = func(ctx context.Context, alias string) (model, error) {
			switch alias {
			case "prism-local":
				return model{Provider: "local", Name: "qwen-32b", Price: price{Input: 0, Output: 0}}, nil
			case "prism-gemini":
				return model{Provider: "gemini", Name: "gemini-2.5-flash", Price: price{Input: 1, CachedInput: 0.1, Output: 4}}, nil
			default:
				return origFind(ctx, alias)
			}
		}
		origKey := g.findKey
		g.findKey = func(ctx context.Context, prov string) (string, error) {
			if prov == "gemini" {
				return "AIza-test", nil
			}
			return origKey(ctx, prov)
		}
	})

	// 1. Claude Code 비스트리밍 → prism-auto → 사내 vLLM(local): max_completion_tokens 생략 + 전화번호 마스킹/복원 + Anthropic 응답 형식
	routeTarget = "prism-local"
	req1, _ := http.NewRequest("POST", baseURL+"/v1/messages", strings.NewReader(`{
		"model":"prism-auto",
		"max_tokens":32000,
		"system":[{"type":"text","text":"너는 코딩 도우미다"}],
		"messages":[
			{"role":"user","content":"연락처 010-1234-5678 확인해줘"}
		]
	}`))
	req1.Header.Set("x-api-key", "prism-key")
	req1.Header.Set("User-Agent", "claude-cli/2.1.332")
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	b1, _ := io.ReadAll(resp1.Body)
	resp1.Body.Close()
	if resp1.StatusCode != 200 {
		t.Fatalf("vLLM 브릿지 비스트리밍 실패 = %d %s", resp1.StatusCode, b1)
	}
	if gotVLLMPath != "/v1/chat/completions" || gotVLLMBody["model"] != "qwen-32b" {
		t.Errorf("vLLM 요청 불일치: path=%q body=%v", gotVLLMPath, gotVLLMBody)
	}
	if _, hasLimit := gotVLLMBody["max_completion_tokens"]; hasLimit {
		t.Errorf("local vLLM에는 Claude max_tokens 상한을 생략해야 함: %v", gotVLLMBody["max_completion_tokens"])
	}
	if !strings.Contains(string(b1), `"type":"message"`) || !strings.Contains(string(b1), "010-1234-5678") || !strings.Contains(string(b1), `"stop_reason":"end_turn"`) {
		t.Errorf("Anthropic 변환 응답 오류: %s", b1)
	}
	e1 := nextLog(t, logs)
	if e1.Model.Provider != "local" || e1.Prism.Task != "claude-code" || e1.Usage == nil || e1.Usage.PromptTokens != 50 {
		t.Errorf("vLLM 브릿지 로그 오류: %+v", e1)
	}

	// 2. Claude Code 스트리밍(텍스트 + 도구 호출 + 경계 마스킹 복원) → prism-auto → 사내 vLLM(local)
	routeTarget = "prism-local"
	req2, _ := http.NewRequest("POST", baseURL+"/v1/messages", strings.NewReader(`{
		"model":"prism-auto",
		"max_tokens":4096,
		"stream":true,
		"tools":[{"name":"Bash","description":"명령 실행","input_schema":{"type":"object","properties":{"cmd":{"type":"string"}}}}],
		"messages":[
			{"role":"user","content":"010-9999-8888 알려주고 ls 실행해"}
		]
	}`))
	req2.Header.Set("x-api-key", "prism-key")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	b2, _ := io.ReadAll(resp2.Body)
	resp2.Body.Close()
	s2 := string(b2)
	if resp2.StatusCode != 200 {
		t.Fatalf("vLLM 브릿지 스트리밍 실패 = %d %s", resp2.StatusCode, s2)
	}
	for _, want := range []string{"event: message_start", "event: content_block_start", "010-9999-8888", `"type":"tool_use"`, `"name":"Bash"`, `"stop_reason":"tool_use"`, "event: message_stop"} {
		if !strings.Contains(s2, want) {
			t.Errorf("Anthropic 스트림에 %q 없음: %s", want, s2)
		}
	}
	e2 := nextLog(t, logs)
	if e2.Usage == nil || e2.Usage.PromptTokens != 90 || e2.Usage.CompletionTokens != 35 {
		t.Errorf("vLLM 스트림 사용량 오류: %+v", e2.Usage)
	}

	// 3. Claude Code 스트리밍 → prism-auto → Gemini: thought 필터링 + thoughtsTokenCount 합산 + tool_result 변환
	routeTarget = "prism-gemini"
	req3, _ := http.NewRequest("POST", baseURL+"/v1/messages", strings.NewReader(`{
		"model":"prism-auto",
		"max_tokens":1024,
		"stream":true,
		"messages":[
			{"role":"user","content":"파일 읽어줘"},
			{"role":"assistant","content":[{"type":"tool_use","id":"tu_1","name":"Read","input":{"path":"a.go"}}]},
			{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu_1","content":"package main"}]}
		]
	}`))
	req3.Header.Set("x-api-key", "prism-key")
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatal(err)
	}
	b3, _ := io.ReadAll(resp3.Body)
	resp3.Body.Close()
	s3 := string(b3)
	if resp3.StatusCode != 200 {
		t.Fatalf("Gemini 브릿지 스트리밍 실패 = %d %s", resp3.StatusCode, s3)
	}
	if gotGeminiPath != "/v1/models/gemini-2.5-flash:streamGenerateContent" || gotGeminiQuery != "alt=sse" {
		t.Errorf("Gemini 경로 오류: path=%q query=%q", gotGeminiPath, gotGeminiQuery)
	}
	if !strings.Contains(gotGeminiBody, `"functionResponse"`) || !strings.Contains(gotGeminiBody, `"Read"`) {
		t.Errorf("Anthropic tool_result가 Gemini functionResponse로 변환되지 않음: %s", gotGeminiBody)
	}
	if strings.Contains(s3, "속생각") || !strings.Contains(s3, "제미나이 답변") || !strings.Contains(s3, "event: message_stop") {
		t.Errorf("Gemini → Anthropic SSE 변환 오류: %s", s3)
	}
	e3 := nextLog(t, logs)
	if e3.Model.Provider != "gemini" || e3.Usage == nil || e3.Usage.PromptTokens != 40 || e3.Usage.CompletionTokens != 20 {
		t.Errorf("Gemini 브릿지 사용량 오류: %+v", e3.Usage)
	}

	// 4. count_tokens는 비-Anthropic 모델에서도 200 근사치를 반환하고 [1m] 접미사도 정규화한다
	routeTarget = "prism-local"
	req4, _ := http.NewRequest("POST", baseURL+"/v1/messages/count_tokens", strings.NewReader(`{
		"model":"prism-auto[1m]","messages":[{"role":"user","content":"hello world"}]
	}`))
	req4.Header.Set("x-api-key", "prism-key")
	resp4, err := http.DefaultClient.Do(req4)
	if err != nil {
		t.Fatal(err)
	}
	b4, _ := io.ReadAll(resp4.Body)
	resp4.Body.Close()
	if resp4.StatusCode != 200 || !strings.Contains(string(b4), `"input_tokens"`) {
		t.Fatalf("비-Anthropic count_tokens 응답 = %d %s", resp4.StatusCode, b4)
	}
}

// TestResponsesBridgeToLocalVLLMAndGemini는 Codex CLI(/v1/responses)가
// 사내 vLLM(local) 및 Gemini 공급사 모델과 비스트리밍·스트리밍·도구 호출·마스킹까지 동작하는지 검증한다.
func TestResponsesBridgeToLocalVLLMAndGemini(t *testing.T) {
	var gotVLLMBody map[string]any
	var gotGeminiPath string
	var routeTarget string

	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/chat/completions":
			json.NewDecoder(r.Body).Decode(&gotVLLMBody)
			if gotVLLMBody["stream"] == true {
				w.Header().Set("Content-Type", "text/event-stream")
				flusher := w.(http.Flusher)
				chunks := []string{
					`{"id":"chatcmpl-x1","model":"qwen-32b","choices":[{"index":0,"delta":{"role":"assistant","content":"메일 [이메"},"finish_reason":null}]}`,
					`{"id":"chatcmpl-x1","model":"qwen-32b","choices":[{"index":0,"delta":{"content":"일_1] 완료"},"finish_reason":null}]}`,
					`{"id":"chatcmpl-x1","model":"qwen-32b","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_sh","type":"function","function":{"name":"shell","arguments":"{\"cmd\":\"pwd\"}"}}]},"finish_reason":"tool_calls"}]}`,
					`{"id":"chatcmpl-x1","model":"qwen-32b","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":25,"total_tokens":125}}`,
				}
				for _, ch := range chunks {
					io.WriteString(w, "data: "+ch+"\n\n")
					flusher.Flush()
				}
				io.WriteString(w, "data: [DONE]\n\n")
				flusher.Flush()
				return
			}
			writeJSON(w, http.StatusOK, object{
				"id": "chatcmpl-x0", "model": "qwen-32b",
				"choices": []object{{
					"index": 0, "finish_reason": "stop",
					"message": object{"role": "assistant", "content": "로컬 코덱스 답변"},
				}},
				"usage": object{"prompt_tokens": 30, "completion_tokens": 10, "total_tokens": 40},
			})

		case strings.HasPrefix(r.URL.Path, "/v1/models/gemini-2.5-flash:"):
			gotGeminiPath = r.URL.Path
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			io.WriteString(w, `data: {"responseId":"resp-g2","modelVersion":"gemini-2.5-flash","candidates":[{"content":{"role":"model","parts":[{"text":"제미나이 코덱스"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":25,"candidatesTokenCount":12,"totalTokenCount":37}}`+"\n\n")
			flusher.Flush()

		default:
			http.NotFound(w, r)
		}
	}, nil, func(g *gateway) {
		base := g.providers["fake"].BaseURL
		g.providers["local"] = provider{BaseURL: base, Local: true, Adapter: vllmAdapter}
		g.providers["gemini"] = provider{BaseURL: base, NeedsKey: true, Adapter: defaultGeminiAdapter}
		g.pickAlias = func(context.Context, chatRequest) routeDecision {
			return routeDecision{Alias: routeTarget, Difficulty: "easy", Reason: "embedding"}
		}
		origFind := g.findModel
		g.findModel = func(ctx context.Context, alias string) (model, error) {
			switch alias {
			case "prism-local":
				return model{Provider: "local", Name: "qwen-32b"}, nil
			case "prism-gemini":
				return model{Provider: "gemini", Name: "gemini-2.5-flash", Price: price{Input: 1, Output: 4}}, nil
			default:
				return origFind(ctx, alias)
			}
		}
		origKey := g.findKey
		g.findKey = func(ctx context.Context, prov string) (string, error) {
			if prov == "gemini" {
				return "AIza-test", nil
			}
			return origKey(ctx, prov)
		}
	})

	// 1. Codex 스트리밍 → prism-auto → 사내 vLLM(local): namespace/custom 도구 변환 + 이메일 경계 복원 + Responses SSE 시퀀스
	routeTarget = "prism-local"
	req1, _ := http.NewRequest("POST", baseURL+"/v1/responses", strings.NewReader(`{
		"model":"prism-auto",
		"stream":true,
		"instructions":"You are Codex",
		"input":[
			{"type":"message","role":"user","content":[{"type":"input_text","text":"dev@company.co.kr 로 알림"}]}
		],
		"tools":[
			{"type":"function","name":"shell","parameters":{"type":"object","properties":{"cmd":{"type":"string"}}}},
			{"type":"custom","name":"apply_patch","description":"패치 적용"},
			{"type":"namespace","name":"ns","tools":[{"type":"function","name":"read_file"}]}
		]
	}`))
	req1.Header.Set("Authorization", "Bearer prism-key")
	req1.Header.Set("User-Agent", "codex_cli_rs/0.160.0")
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	b1, _ := io.ReadAll(resp1.Body)
	resp1.Body.Close()
	s1 := string(b1)
	if resp1.StatusCode != 200 {
		t.Fatalf("Codex → vLLM 스트리밍 실패 = %d %s", resp1.StatusCode, s1)
	}
	for _, want := range []string{"event: response.created", "event: response.output_text.delta", "dev@company.co.kr", "event: response.function_call_arguments.delta", `"name":"shell"`, "event: response.completed"} {
		if !strings.Contains(s1, want) {
			t.Errorf("Responses 스트림에 %q 없음: %s", want, s1)
		}
	}
	if strings.Contains(s1, "[이메일_1]") {
		t.Errorf("복원되지 않은 이름표가 남음: %s", s1)
	}
	e1 := nextLog(t, logs)
	if e1.Model.Provider != "local" || e1.Prism.Task != "codex" || e1.Usage == nil || e1.Usage.PromptTokens != 100 || e1.Usage.CompletionTokens != 25 {
		t.Errorf("Codex → vLLM 로그 오류: %+v", e1)
	}

	// 2. Codex 스트리밍 → prism-auto → Gemini
	routeTarget = "prism-gemini"
	req2, _ := http.NewRequest("POST", baseURL+"/v1/responses", strings.NewReader(`{
		"model":"prism-auto",
		"stream":true,
		"input":"간단히 답해줘"
	}`))
	req2.Header.Set("Authorization", "Bearer prism-key")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	b2, _ := io.ReadAll(resp2.Body)
	resp2.Body.Close()
	s2 := string(b2)
	if resp2.StatusCode != 200 || gotGeminiPath != "/v1/models/gemini-2.5-flash:streamGenerateContent" {
		t.Fatalf("Codex → Gemini 스트리밍 실패 = %d path=%q body=%s", resp2.StatusCode, gotGeminiPath, s2)
	}
	if !strings.Contains(s2, "제미나이 코덱스") || !strings.Contains(s2, "event: response.completed") {
		t.Errorf("Gemini → Responses 변환 오류: %s", s2)
	}
	e2 := nextLog(t, logs)
	if e2.Model.Provider != "gemini" || e2.Usage == nil || e2.Usage.PromptTokens != 25 || e2.Usage.CompletionTokens != 12 {
		t.Errorf("Codex → Gemini 사용량 오류: %+v", e2.Usage)
	}
}

// TestResponsesPreviousResponseIDNeverBridges는 previous_response_id가 있는 이어 말하기 요청이
// 비-OpenAI 브릿지(vLLM·Gemini)로 흘러가 이전 맥락을 버리는 일이 없고,
// 네이티브 OpenAI 별칭으로 우회하거나 네이티브 별칭이 없으면 400 unsupported_parameter로 거부하는지 검증한다.
func TestResponsesPreviousResponseIDNeverBridges(t *testing.T) {
	// 1. responsesToChatRequest 단위 검증: previous_response_id가 null이 아니면 errUnsupported
	_, err := responsesToChatRequest(nativeRequest{
		Alias: "prism-local",
		Fields: map[string]json.RawMessage{
			"model":                json.RawMessage(`"prism-local"`),
			"previous_response_id": json.RawMessage(`"resp_prev_99"`),
			"input":                json.RawMessage(`"이어서 설명해줘"`),
		},
	}, model{Provider: "local", Name: "qwen-32b"})
	if err == nil {
		t.Fatal("previous_response_id가 있는데 responsesToChatRequest가 변환을 허용함")
	}

	// 2. Auto Router가 local을 골랐지만 네이티브 OpenAI 별칭(prism-codex)이 등록돼 있으면 네이티브 /v1/responses로 우회한다
	var gotPath string
	var gotBody map[string]any
	bridgeCalled := false
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		if r.URL.Path != "/v1/responses" {
			bridgeCalled = true
			http.Error(w, "should not bridge", http.StatusInternalServerError)
			return
		}
		json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{
			"id":"resp_next","object":"response","status":"completed","model":"gpt-5.4",
			"output":[{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"output_text","text":"이전 대화 이어받음"}]}],
			"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}
		}`)
	}, nil, func(g *gateway) {
		base := g.providers["fake"].BaseURL
		g.providers["local"] = provider{BaseURL: base, Local: true, Adapter: vllmAdapter}
		g.providers["gemini"] = provider{BaseURL: base, NeedsKey: true, Adapter: defaultGeminiAdapter}
		g.pickAlias = func(context.Context, chatRequest) routeDecision {
			return routeDecision{Alias: "prism-fast", Difficulty: "easy", Reason: "embedding"}
		}
		g.findModel = func(_ context.Context, alias string) (model, error) {
			switch alias {
			case "prism-fast":
				return model{Provider: "local", Name: "qwen-32b"}, nil
			case "prism-smart":
				return model{Provider: "gemini", Name: "gemini-2.5-flash"}, nil
			case "prism-codex":
				return model{Provider: "fake", Name: "gpt-5.4"}, nil
			default:
				return model{}, errModelNotFound
			}
		}
		g.listAliasInfos = func(context.Context) ([]aliasInfo, error) {
			return []aliasInfo{
				{Alias: "prism-fast", Provider: "local"},
				{Alias: "prism-smart", Provider: "gemini"},
				{Alias: "prism-codex", Provider: "fake"},
			}, nil
		}
	})

	req1, _ := http.NewRequest("POST", baseURL+"/v1/responses", strings.NewReader(`{
		"model":"prism-auto",
		"previous_response_id":"resp_prev_1",
		"input":"아까 말한 함수 마저 써줘"
	}`))
	req1.Header.Set("Authorization", "Bearer prism-key")
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	b1, _ := io.ReadAll(resp1.Body)
	resp1.Body.Close()
	if resp1.StatusCode != 200 || bridgeCalled || gotPath != "/v1/responses" {
		t.Fatalf("네이티브 OpenAI 우회 실패: status=%d path=%q bridgeCalled=%v body=%s", resp1.StatusCode, gotPath, bridgeCalled, b1)
	}
	if gotBody["previous_response_id"] != "resp_prev_1" || gotBody["model"] != "gpt-5.4" {
		t.Errorf("previous_response_id 또는 모델명 누락: %v", gotBody)
	}
	if resp1.Header.Get("X-Prism-Routed-Alias") != "prism-codex" {
		t.Errorf("우회된 별칭 헤더 불일치: %q", resp1.Header.Get("X-Prism-Routed-Alias"))
	}
	e1 := nextLog(t, logs)
	if e1.Alias != "prism-codex" || e1.Model.Provider != "fake" || e1.RouteReason != "native_required" {
		t.Errorf("네이티브 우회 로그 불일치: %+v", e1)
	}

	// 3. 사용 가능한 네이티브 OpenAI 별칭이 전혀 없으면 브릿지로 보내지 않고 400 unsupported_parameter를 돌려준다
	upstreamHit := false
	baseURL2, logs2 := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		upstreamHit = true
		http.Error(w, "must not call upstream", http.StatusInternalServerError)
	}, nil, func(g *gateway) {
		base := g.providers["fake"].BaseURL
		g.providers["local"] = provider{BaseURL: base, Local: true, Adapter: vllmAdapter}
		g.providers["gemini"] = provider{BaseURL: base, NeedsKey: true, Adapter: defaultGeminiAdapter}
		g.pickAlias = func(context.Context, chatRequest) routeDecision {
			return routeDecision{Alias: "prism-fast", Difficulty: "easy", Reason: "embedding"}
		}
		g.findModel = func(_ context.Context, alias string) (model, error) {
			switch alias {
			case "prism-fast":
				return model{Provider: "local", Name: "qwen-32b"}, nil
			case "prism-smart":
				return model{Provider: "gemini", Name: "gemini-2.5-flash"}, nil
			default:
				return model{}, errModelNotFound
			}
		}
		g.listAliasInfos = func(context.Context) ([]aliasInfo, error) {
			return []aliasInfo{
				{Alias: "prism-fast", Provider: "local"},
				{Alias: "prism-smart", Provider: "gemini"},
			}, nil
		}
	})

	req2, _ := http.NewRequest("POST", baseURL2+"/v1/responses", strings.NewReader(`{
		"model":"prism-auto",
		"previous_response_id":"resp_prev_2",
		"input":"이어서 답해줘"
	}`))
	req2.Header.Set("Authorization", "Bearer prism-key")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	b2, _ := io.ReadAll(resp2.Body)
	resp2.Body.Close()
	if upstreamHit {
		t.Fatal("네이티브 OpenAI 별칭이 없는데 비-OpenAI 업스트림을 호출함")
	}
	if resp2.StatusCode != http.StatusBadRequest || !strings.Contains(string(b2), "unsupported_parameter") || !strings.Contains(string(b2), "previous_response_id") {
		t.Fatalf("예상 400 unsupported_parameter와 다름: %d %s", resp2.StatusCode, b2)
	}
	e2 := nextLog(t, logs2)
	if e2.Status != http.StatusBadRequest || e2.ErrorCode != "unsupported_parameter" {
		t.Errorf("거부 로그 불일치: %+v", e2)
	}
}
