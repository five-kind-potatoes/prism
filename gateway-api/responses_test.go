package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestResponsesNonStreamAndUsage(t *testing.T) {
	var gotPath, gotAuth string
	var gotBody map[string]any
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{
			"id":"resp_123","object":"response","status":"completed","model":"gpt-5.4",
			"output":[{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"output_text","text":"테스트 통과"}]}],
			"usage":{"input_tokens":500,"input_tokens_details":{"cached_tokens":300},"output_tokens":80,"total_tokens":580}
		}`)
	}, nil, func(g *gateway) {
		g.pickAlias = func(context.Context, chatRequest) routeDecision {
			return routeDecision{Alias: "prism-codex", Difficulty: "hard", Reason: "tool_use"}
		}
	})

	req, _ := http.NewRequest("POST", baseURL+"/v1/responses", strings.NewReader(`{
		"model":"prism-auto",
		"instructions":"You are Codex",
		"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"함수 만들어줘"}]}],
		"tools":[{"type":"function","name":"shell","parameters":{"type":"object"}}]
	}`))
	req.Header.Set("Authorization", "Bearer prism-virtual-key")
	req.Header.Set("User-Agent", "codex_cli_rs/0.24.0")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "테스트 통과") {
		t.Fatalf("응답 = %d %s", resp.StatusCode, body)
	}
	if gotPath != "/v1/responses" || gotAuth != "Bearer real-openai-key" {
		t.Errorf("공급사 경로/인증 불일치: path=%q auth=%q", gotPath, gotAuth)
	}
	if gotBody["model"] != "gpt-5.4" {
		t.Errorf("치환된 모델명 = %v", gotBody["model"])
	}

	e := nextLog(t, logs)
	if e.Status != 200 || e.Alias != "prism-codex" || e.Model.Name != "gpt-5.4" || e.Prism.Task != "codex" {
		t.Errorf("로그 메타데이터 불일치: %+v", e)
	}
	if e.Usage == nil || e.Usage.PromptTokens != 500 || e.Usage.CompletionTokens != 80 ||
		e.Usage.PromptTokensDetails.CachedTokens != 300 {
		t.Errorf("Responses 사용량 불일치: %+v", e.Usage)
	}
}

func TestResponsesStreamMaskRestoreAndUsage(t *testing.T) {
	var upstreamSaw string
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		upstreamSaw = string(raw)
		w.Header().Set("Content-Type", "text/event-stream")
		send := func(name, data string) {
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", name, data)
			w.(http.Flusher).Flush()
		}
		send("response.created", `{"type":"response.created","response":{"id":"resp_s1","object":"response","status":"in_progress"}}`)
		send("response.output_text.delta", `{"type":"response.output_text.delta","item_id":"msg_1","content_index":0,"delta":"메일은 [이메"}`)
		send("response.output_text.delta", `{"type":"response.output_text.delta","item_id":"msg_1","content_index":0,"delta":"일_1] 입니다"}`)
		send("response.output_text.done", `{"type":"response.output_text.done","item_id":"msg_1","content_index":0,"text":"메일은 [이메일_1] 입니다"}`)
		send("response.completed", `{"type":"response.completed","response":{"id":"resp_s1","object":"response","status":"completed","output":[{"id":"msg_1","type":"message","content":[{"type":"output_text","text":"메일은 [이메일_1] 입니다"}]}],"usage":{"input_tokens":200,"input_tokens_details":{"cached_tokens":50},"output_tokens":30,"total_tokens":230}}}`)
	}, nil, func(g *gateway) {
		g.pickAlias = func(context.Context, chatRequest) routeDecision {
			return routeDecision{Alias: "prism-codex", Difficulty: "easy", Reason: "embedding"}
		}
	})

	req, _ := http.NewRequest("POST", baseURL+"/v1/responses", strings.NewReader(`{
		"model":"prism-auto",
		"stream":true,
		"input":"dev@company.co.kr 로 알림 코드 작성해줘"
	}`))
	req.Header.Set("Authorization", "Bearer prism-virtual-key")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	got := string(raw)

	if strings.Contains(upstreamSaw, "dev@company.co.kr") || !strings.Contains(upstreamSaw, "[이메일_1]") {
		t.Fatalf("공급사에 이메일이 마스킹되지 않음: %s", upstreamSaw)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("상태 코드 = %d, body = %s", resp.StatusCode, got)
	}
	if strings.Contains(got, "[이메일_1]") {
		t.Fatalf("Responses 스트림에 이름표가 남음: %s", got)
	}
	if strings.Count(got, "dev@company.co.kr") < 3 {
		t.Fatalf("delta, done, completed 모두에 이메일이 복원되지 않음: %s", got)
	}

	e := nextLog(t, logs)
	if e.Status != 200 || !e.Stream || e.FirstTokenMS == nil || e.PersonalInfo["이메일"] != 1 {
		t.Errorf("스트림 로그 불일치: %+v", e)
	}
	if e.Usage == nil || e.Usage.PromptTokens != 200 || e.Usage.CompletionTokens != 30 ||
		e.Usage.PromptTokensDetails.CachedTokens != 50 {
		t.Errorf("스트림 사용량 불일치: %+v", e.Usage)
	}
}

func TestResponsesGuardsAndPreviousResponseID(t *testing.T) {
	var calledModels []string
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		json.NewDecoder(r.Body).Decode(&body)
		m, _ := body["model"].(string)
		calledModels = append(calledModels, m)
		w.WriteHeader(http.StatusInternalServerError)
		io.WriteString(w, `{"error":{"message":"boom"}}`)
	}, func() caller {
		return caller{KeyID: 1, TeamID: 2, Limits: limits{Budget: 100 * dollar, OnLimit: onLimitBlock}}
	}, func(g *gateway) {
		g.pickAlias = func(context.Context, chatRequest) routeDecision {
			return routeDecision{Alias: "prism-codex", Difficulty: "hard", Reason: "tool_use"}
		}
		g.findFallbacks = func(context.Context, string, string) ([]model, error) {
			return []model{{Provider: "fake", Name: "gpt-5.4-mini", Price: price{Input: 0.4, Output: 1.6}}}, nil
		}
	})

	// 1. 기존 고정 별칭(prism-codex 등)으로 들어와도 400으로 끊지 않고 prism-auto로 무중단 라우팅한다
	req1, _ := http.NewRequest("POST", baseURL+"/v1/responses", strings.NewReader(`{
		"model":"prism-codex","input":"안녕"
	}`))
	req1.Header.Set("Authorization", "Bearer prism-key")
	resp1, _ := http.DefaultClient.Do(req1)
	resp1.Body.Close()
	if resp1.StatusCode == 400 || resp1.Header.Get("X-Prism-Routed-Alias") != "prism-codex" {
		t.Errorf("기존 고정 별칭 무중단 라우팅 실패: status=%d header=%q", resp1.StatusCode, resp1.Header.Get("X-Prism-Routed-Alias"))
	}
	if e1 := nextLog(t, logs); e1.Requested != "prism-auto" {
		t.Errorf("기존 고정 별칭 요청이 prism-auto로 기록되지 않음: %+v", e1)
	}
	calledModels = nil

	// 2. 예산 차단 팀에서 web_search_preview 같은 과금 예측 불가 툴은 거부
	req2, _ := http.NewRequest("POST", baseURL+"/v1/responses", strings.NewReader(`{
		"model":"prism-auto","input":"검색해줘","tools":[{"type":"web_search_preview"}]
	}`))
	req2.Header.Set("Authorization", "Bearer prism-key")
	resp2, _ := http.DefaultClient.Do(req2)
	b2, _ := io.ReadAll(resp2.Body)
	resp2.Body.Close()
	if resp2.StatusCode != 400 || !strings.Contains(string(b2), "cost_not_predictable") {
		t.Errorf("web_search_preview 응답 = %d %s", resp2.StatusCode, b2)
	}
	_ = nextLog(t, logs)

	// 3. Codex의 namespace와 캐시 전용 web_search(external_web_access: false)는 예산 차단 팀에서도 허용되어야 한다
	reqNs, _ := http.NewRequest("POST", baseURL+"/v1/responses", strings.NewReader(`{
		"model":"prism-auto","input":"안녕","tools":[{"type":"namespace","name":"local","tools":[]},{"type":"web_search","external_web_access":false}]
	}`))
	reqNs.Header.Set("Authorization", "Bearer prism-key")
	respNs, _ := http.DefaultClient.Do(reqNs)
	respNs.Body.Close()
	if respNs.StatusCode == 400 {
		t.Errorf("Codex namespace 도구가 잘못 차단됨: %d", respNs.StatusCode)
	}
	_ = nextLog(t, logs)
	calledModels = nil

	// 4. previous_response_id가 있으면 대체 모델(gpt-5.4-mini)로 폴백하지 않아야 한다
	req3, _ := http.NewRequest("POST", baseURL+"/v1/responses", strings.NewReader(`{
		"model":"prism-auto","previous_response_id":"resp_prev_1","input":"이어서 작업해줘"
	}`))
	req3.Header.Set("Authorization", "Bearer prism-key")
	resp3, _ := http.DefaultClient.Do(req3)
	resp3.Body.Close()
	if resp3.StatusCode != http.StatusBadGateway {
		t.Errorf("previous_response_id 실패 응답 = %d", resp3.StatusCode)
	}
	for _, m := range calledModels {
		if m != "gpt-5.4" {
			t.Errorf("previous_response_id 요청이 대체 모델로 넘어감: %v", calledModels)
		}
	}
	_ = nextLog(t, logs)
}

func TestResponsesReasoningUsesAnswerLimitAndResetsTimer(t *testing.T) {
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		send := func(name, data string) {
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", name, data)
			w.(http.Flusher).Flush()
		}
		send("response.created", `{"type":"response.created","response":{"id":"resp_r1","object":"response","status":"in_progress"}}`)
		send("response.in_progress", `{"type":"response.in_progress","response":{"id":"resp_r1","object":"response","status":"in_progress"}}`)
		// firstTokenLimit(50ms)보다 길게 조용히 생각(80ms)한 뒤 reasoning 신호를 계속 보낸다(총 > answerLimit 140ms)
		time.Sleep(80 * time.Millisecond)
		send("response.output_item.added", `{"type":"response.output_item.added","output_index":0,"item":{"id":"rs_1","type":"reasoning"}}`)
		for i := 0; i < 3; i++ {
			time.Sleep(55 * time.Millisecond)
			send("response.reasoning_summary_text.delta", `{"type":"response.reasoning_summary_text.delta","item_id":"rs_1","delta":"생각 중"}`)
		}
		send("response.output_text.delta", `{"type":"response.output_text.delta","item_id":"msg_1","content_index":0,"delta":"추론 완료"}`)
		send("response.completed", `{"type":"response.completed","response":{"id":"resp_r1","object":"response","status":"completed","output":[{"id":"msg_1","type":"message","content":[{"type":"output_text","text":"추론 완료"}]}],"usage":{"input_tokens":300,"output_tokens":70,"total_tokens":370}}}`)
	}, nil, func(g *gateway) {
		g.pickAlias = func(context.Context, chatRequest) routeDecision {
			return routeDecision{Alias: "prism-codex", Difficulty: "hard", Reason: "complex_input"}
		}
		g.firstTokenLimit = 50 * time.Millisecond
		g.answerLimit = 140 * time.Millisecond
		g.timeout = 2 * time.Second
	})

	req, _ := http.NewRequest("POST", baseURL+"/v1/responses", strings.NewReader(`{
		"model":"prism-auto","stream":true,"input":"깊은 추론 문제"
	}`))
	req.Header.Set("Authorization", "Bearer prism-key")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 || !strings.Contains(string(body), "추론 완료") {
		t.Fatalf("Codex 추론 응답이 끊김: status=%d body=%s", resp.StatusCode, body)
	}
	e := nextLog(t, logs)
	if e.Status != 200 || e.ErrorCode != "" || e.Usage == nil || e.Usage.CompletionTokens != 70 {
		t.Errorf("Codex 추론 로그 불일치: %+v", e)
	}
}

func TestResponsesFallbackToRequestedAliasWhenRoutedModelUnconfigured(t *testing.T) {
	// CI처럼 prism-fast/prism-smart의 공급사 키가 없는 환경에서 prism-fake를 호출할 때
	// 미설정 모델 때문에 503이 나지 않고 원래 요청한 prism-fake로 폴백해 서비스 한도(402)까지 정상 동작해야 한다.
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		t.Error("서비스 한도 초과 요청이 공급사까지 전달됐다")
	}, nil, func(g *gateway) {
		g.budget = &overService{}
		g.providers["openai"] = provider{BaseURL: "https://api.openai.com/v1", NeedsKey: true, Adapter: defaultOpenAIAdapter}
		g.providers["fake-keyless"] = provider{BaseURL: g.providers["fake"].BaseURL, NeedsKey: false, Adapter: defaultOpenAIAdapter}
		g.findModel = func(_ context.Context, alias string) (model, error) {
			switch alias {
			case "prism-smart", "prism-fast":
				return model{Provider: "openai", Name: "gpt-6-luna", Price: price{Input: 1, Output: 2}}, nil
			case "prism-fake":
				return model{Provider: "fake-keyless", Name: "fake-model", Price: price{Input: 1, Output: 2}}, nil
			default:
				return model{}, errModelNotFound
			}
		}
		g.findKey = func(context.Context, string) (string, error) { return "", errNoProviderKey }
	})

	req, _ := http.NewRequest("POST", baseURL+"/v1/responses", strings.NewReader(`{
		"model":"prism-fake","input":"안녕하세요"
	}`))
	req.Header.Set("Authorization", "Bearer prism-key")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusPaymentRequired || !strings.Contains(string(body), "service_limit_exceeded") {
		t.Fatalf("미설정 라우터 폴백 + 서비스 한도 응답 = %d %s", resp.StatusCode, body)
	}
	if e := nextLog(t, logs); e.ErrorCode != "service_limit_exceeded" || e.Alias != "prism-fake" {
		t.Errorf("로그 불일치: %+v", e)
	}
}
