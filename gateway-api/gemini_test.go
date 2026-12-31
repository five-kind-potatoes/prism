package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

func toGemini(t *testing.T, body string) ([]byte, []string, error) {
	t.Helper()
	req, err := parseChat([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	return req.geminiBody(model{Provider: "gemini", Name: "gemini-2.5-flash"})
}

func TestGeminiRequest(t *testing.T) {
	tests := []struct{ name, in, want, ignored string }{
		{
			"기본값",
			`{"model":"a","messages":[{"role":"user","content":"안녕"}],"prism":{"task":"t"},"stop":null}`,
			`{"contents":[{"role":"user","parts":[{"text":"안녕"}]}],"generationConfig":{"maxOutputTokens":16000}}`,
			"",
		},
		{
			"생성 옵션과 JSON 형식",
			`{"model":"a","stream":true,"temperature":0.2,"top_p":0.9,"presence_penalty":0.1,"frequency_penalty":0.2,"seed":7,"n":1,"stop":"끝",
				"max_completion_tokens":200,"reasoning_effort":"low","response_format":{"type":"json_object"},
				"messages":[{"role":"user","name":"kim","content":"안녕"}]}`,
			`{"contents":[{"role":"user","parts":[{"text":"안녕"}]}],
				"generationConfig":{"maxOutputTokens":200,"temperature":0.2,"topP":0.9,"presencePenalty":0.1,"frequencyPenalty":0.2,"seed":7,"stopSequences":["끝"],"responseMimeType":"application/json"}}`,
			"messages.name,reasoning_effort",
		},
		{
			"도구 호출과 도구 결과 대화",
			`{"model":"a","messages":[
				{"role":"system","content":"친절하게"},{"role":"developer","content":[{"type":"text","text":"짧게"}]},
				{"role":"user","content":"연차는?"},
				{"role":"assistant","content":null,"tool_calls":[
					{"id":"c1","type":"function","function":{"name":"get_leave","arguments":"{\"employee\":\"kim\"}"}},
					{"id":"c2","type":"function","function":{"name":"today","arguments":""}}]},
				{"role":"tool","tool_call_id":"c1","content":"{\"days\":7}"},{"role":"tool","tool_call_id":"c2","content":"2026-12-31"},
				{"role":"user","content":"고마워"}],
				"tools":[
					{"type":"function","function":{"name":"get_leave","description":"연차 조회","parameters":{"type":"object","properties":{"employee":{"type":"string"}},"additionalProperties":false}}},
					{"type":"function","function":{"name":"today"}}],
				"tool_choice":{"type":"function","function":{"name":"get_leave"}}}`,
			`{"systemInstruction":{"parts":[{"text":"친절하게\n\n짧게"}]},
				"contents":[
					{"role":"user","parts":[{"text":"연차는?"}]},
					{"role":"model","parts":[
						{"functionCall":{"name":"get_leave","args":{"employee":"kim"}}},
						{"functionCall":{"name":"today","args":{}}}]},
					{"role":"user","parts":[
						{"functionResponse":{"name":"get_leave","response":{"days":7}}},
						{"functionResponse":{"name":"today","response":{"output":"2026-12-31"}}},
						{"text":"고마워"}]}],
				"generationConfig":{"maxOutputTokens":16000},
				"tools":[{"functionDeclarations":[
					{"name":"get_leave","description":"연차 조회","parametersJsonSchema":{"type":"object","properties":{"employee":{"type":"string"}},"additionalProperties":false}},
					{"name":"today","parametersJsonSchema":{"type":"object","properties":{}}}]}],
				"toolConfig":{"functionCallingConfig":{"mode":"ANY","allowedFunctionNames":["get_leave"]}}}`,
			"",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, ignored, err := toGemini(t, tt.in)
			if err != nil {
				t.Fatal(err)
			}
			sameJSON(t, got, tt.want)
			if strings.Join(ignored, ",") != tt.ignored {
				t.Errorf("뺀 항목 = %v, 기대 = %q", ignored, tt.ignored)
			}
		})
	}
}

func TestGeminiToolChoice(t *testing.T) {
	for in, want := range map[string]string{
		`"auto"`:                                      `{"functionCallingConfig":{"mode":"AUTO"}}`,
		`"none"`:                                      `{"functionCallingConfig":{"mode":"NONE"}}`,
		`"required"`:                                  `{"functionCallingConfig":{"mode":"ANY"}}`,
		`{"type":"function","function":{"name":"f"}}`: `{"functionCallingConfig":{"mode":"ANY","allowedFunctionNames":["f"]}}`,
	} {
		got, err := geminiToolChoice(json.RawMessage(in))
		if err != nil {
			t.Fatal(err)
		}
		data, _ := json.Marshal(got)
		sameJSON(t, data, want)
	}
}

func TestGeminiRejectsUnsupported(t *testing.T) {
	url, logs := startGateway(t, func(http.ResponseWriter, *http.Request) {
		t.Error("바꿀 수 없는 요청이 Gemini까지 전달됐다")
	}, time.Second, func(g *gateway) {
		g.providers["fake-gemini"] = provider{BaseURL: g.providers["fake"].BaseURL, Adapter: defaultGeminiAdapter}
		g.findModel = func(context.Context, string) (model, error) {
			return model{Provider: "fake-gemini", Name: "gemini-2.5-flash", Price: price{Input: 1, Output: 2}}, nil
		}
	})
	user := `"messages":[{"role":"user","content":"안녕"}]`
	for name, rest := range map[string]string{
		"답변 여러 개":   user + `,"n":2`,
		"모르는 항목":    user + `,"temprature":1`,
		"빈 질문":      `"messages":[{"role":"user","content":" "}]`,
		"모르는 역할":    `"messages":[{"role":"robot","content":"안녕"}]`,
		"다른 종류 도구":  user + `,"tools":[{"type":"custom","custom":{"name":"x"}}]`,
		"도구 이름 없음":  `"messages":[{"role":"tool","tool_call_id":"missing","content":"7일"}]`,
		"깨진 도구 인자":  `"messages":[{"role":"assistant","tool_calls":[{"id":"c","function":{"name":"f","arguments":"{"}}]}]`,
		"logprobs":   user + `,"logprobs":true`,
	} {
		t.Run(name, func(t *testing.T) {
			resp := ask(t, t.Context(), url, `{"model":"gemini",`+rest+`}`)
			body, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != 400 || !strings.Contains(string(body), "unsupported_parameter") {
				t.Errorf("응답 = %d %s", resp.StatusCode, body)
			}
		})
	}
	if len(logs) != 0 {
		t.Errorf("실행 전 거부는 기록하지 않아야 함: %d", len(logs))
	}
}

func TestGeminiNonStreamAnswerAndTokens(t *testing.T) {
	var gotPath, gotKey, gotAuth string
	url, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotKey = r.Header.Get("x-goog-api-key")
		gotAuth = r.Header.Get("Authorization")
		writeJSON(w, http.StatusOK, object{
			"responseId":   "resp-gemini-1",
			"modelVersion": "gemini-2.5-flash",
			"candidates": []object{{
				"content": object{
					"role": "model",
					"parts": []object{
						{"thought": true, "text": "속으로 생각하는 중"},
						{"text": "안녕하세요, [전화번호_1]로 연락드릴게요."},
					},
				},
				"finishReason": "STOP",
			}},
			"usageMetadata": object{
				"promptTokenCount":        100,
				"cachedContentTokenCount": 40,
				"candidatesTokenCount":    20,
				"thoughtsTokenCount":      30,
				"totalTokenCount":         150,
			},
		})
	}, 5*time.Second, func(g *gateway) {
		g.providers["gemini"] = provider{BaseURL: g.providers["fake"].BaseURL, NeedsKey: true, Adapter: defaultGeminiAdapter}
		g.findModel = func(context.Context, string) (model, error) {
			return model{Provider: "gemini", Name: "gemini-2.5-flash", Price: price{Input: 1, CachedInput: 0.1, Output: 4}}, nil
		}
		g.findKey = func(_ context.Context, p string) (string, error) {
			if p == "gemini" {
				return "AIza-test-key", nil
			}
			return "", errNoProviderKey
		}
	})

	resp := ask(t, t.Context(), url, `{"model":"prism-gemini","messages":[{"role":"user","content":"제 번호는 010-1234-5678입니다"}]}`)
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.StatusCode, raw)
	}
	if gotPath != "/v1/models/gemini-2.5-flash:generateContent" || gotKey != "AIza-test-key" || gotAuth != "" {
		t.Fatalf("요청 헤더/경로 불일치: path=%q key=%q auth=%q", gotPath, gotKey, gotAuth)
	}
	var out struct {
		ID      string `json:"id"`
		Model   string `json:"model"`
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
		Usage usage `json:"usage"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	if out.ID != "resp-gemini-1" || out.Model != "gemini-2.5-flash" {
		t.Errorf("메타데이터 = %+v", out)
	}
	// thought 텍스트는 빠지고 가렸던 전화번호는 원래 값으로 복원되어야 한다
	if len(out.Choices) != 1 || out.Choices[0].Message.Content != "안녕하세요, 010-1234-5678로 연락드릴게요." || out.Choices[0].FinishReason != "stop" {
		t.Errorf("답변 = %+v", out.Choices)
	}
	// thoughtsTokenCount(30)가 CompletionTokens(20+30=50)에 합산되고, CachedTokens(40)가 유지되어야 한다
	if out.Usage.PromptTokens != 100 || out.Usage.PromptTokensDetails.CachedTokens != 40 || out.Usage.CompletionTokens != 50 || out.Usage.TotalTokens != 150 {
		t.Errorf("사용량 = %+v", out.Usage)
	}
	entry := nextLog(t, logs)
	if entry.Model.Provider != "gemini" || entry.Usage == nil || entry.Usage.CompletionTokens != 50 {
		t.Errorf("기록 = %+v", entry)
	}
}

func TestGeminiNonStreamToolCallAndSafetyBlock(t *testing.T) {
	// 1. 도구 호출 시 finishReason=STOP이어도 OpenAI finish_reason=tool_calls로 변환
	toolBody := []byte(`{
		"responseId": "g-tool",
		"modelVersion": "gemini-2.5-flash",
		"candidates": [{
			"content": {"role": "model", "parts": [{"functionCall": {"name": "get_leave", "args": {"employee": "kim"}}}]},
			"finishReason": "STOP"
		}],
		"usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 5, "totalTokenCount": 15}
	}`)
	got, used, err := answerFromGemini(toolBody)
	if err != nil || used == nil || used.TotalTokens != 15 {
		t.Fatalf("err=%v used=%+v", err, used)
	}
	var parsed struct {
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content   any `json:"content"`
				ToolCalls []struct {
					ID       string `json:"id"`
					Type     string `json:"type"`
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(got, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.Choices[0].FinishReason != "tool_calls" || parsed.Choices[0].Message.Content != nil {
		t.Fatalf("도구 호출 변환 실패: %s", got)
	}
	if len(parsed.Choices[0].Message.ToolCalls) != 1 || parsed.Choices[0].Message.ToolCalls[0].Function.Name != "get_leave" {
		t.Fatalf("tool_calls = %+v", parsed.Choices[0].Message.ToolCalls)
	}

	// 2. 프롬프트 안전 필터 차단(candidates 없음 + promptFeedback.blockReason)
	blockedBody := []byte(`{"responseId":"g-safe","modelVersion":"gemini-2.5-flash","promptFeedback":{"blockReason":"SAFETY"},"usageMetadata":{"promptTokenCount":8,"totalTokenCount":8}}`)
	gotBlocked, usedBlocked, err := answerFromGemini(blockedBody)
	if err != nil || usedBlocked == nil || usedBlocked.PromptTokens != 8 {
		t.Fatalf("안전 차단 변환 실패: err=%v used=%+v", err, usedBlocked)
	}
	if !strings.Contains(string(gotBlocked), `"finish_reason":"content_filter"`) {
		t.Fatalf("finish_reason이 content_filter가 아님: %s", gotBlocked)
	}
}

func TestGeminiStreamWithThoughtAndMaskRestore(t *testing.T) {
	var gotPath, gotQuery string
	url, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotQuery = r.URL.Path, r.URL.RawQuery
		w.Header().Set("Content-Type", "text/event-stream")
		flusher := w.(http.Flusher)
		events := []string{
			`{"responseId":"gs-1","modelVersion":"gemini-2.5-flash","candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"내부 추론"}]}}]}`,
			`{"responseId":"gs-1","modelVersion":"gemini-2.5-flash","candidates":[{"content":{"role":"model","parts":[{"text":"번호는 [전화"}]}}]}`,
			`{"responseId":"gs-1","modelVersion":"gemini-2.5-flash","candidates":[{"content":{"role":"model","parts":[{"text":"번호_1] 입니다"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":6,"thoughtsTokenCount":4,"totalTokenCount":22}}`,
		}
		for _, ev := range events {
			io.WriteString(w, "data: "+ev+"\n\n")
			flusher.Flush()
		}
	}, 5*time.Second, func(g *gateway) {
		g.providers["fake-gemini"] = provider{BaseURL: g.providers["fake"].BaseURL, Adapter: defaultGeminiAdapter}
		g.findModel = func(context.Context, string) (model, error) {
			return model{Provider: "fake-gemini", Name: "gemini-2.5-flash", Price: price{Input: 1, Output: 2}}, nil
		}
	})

	resp := ask(t, t.Context(), url, `{"model":"prism-gemini","stream":true,"stream_options":{"include_usage":true},"messages":[{"role":"user","content":"전화 010-9999-8888"}]}`)
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.StatusCode, raw)
	}
	if gotPath != "/v1/models/gemini-2.5-flash:streamGenerateContent" || gotQuery != "alt=sse" {
		t.Fatalf("스트리밍 경로/쿼리 불일치: path=%q query=%q", gotPath, gotQuery)
	}
	text := string(raw)
	if strings.Contains(text, "내부 추론") {
		t.Fatalf("thought 텍스트가 스트림에 노출됨: %s", text)
	}
	if !strings.Contains(text, "010-9999-8888") {
		t.Fatalf("가린 전화번호가 복원되지 않음: %s", text)
	}
	if !strings.Contains(text, "data: [DONE]") {
		t.Fatalf("[DONE] 신호가 없음: %s", text)
	}
	entry := nextLog(t, logs)
	if entry.Usage == nil || entry.Usage.PromptTokens != 12 || entry.Usage.CompletionTokens != 10 {
		t.Errorf("스트리밍 사용량 기록 오류: %+v", entry.Usage)
	}
}

func TestKnownProvidersIncludesGemini(t *testing.T) {
	t.Setenv("FAKE_LLM_URL", "http://fake-llm:8000/v1")
	p := knownProviders()
	g, ok := p["gemini"]
	if !ok || !g.NeedsKey || g.BaseURL != "https://generativelanguage.googleapis.com/v1beta" {
		t.Fatalf("gemini 공급사 설정 오류: ok=%v %+v", ok, g)
	}
	fg, ok := p["fake-gemini"]
	if !ok || fg.NeedsKey || fg.BaseURL != "http://fake-llm:8000/v1" {
		t.Fatalf("fake-gemini 공급사 설정 오류: ok=%v %+v", ok, fg)
	}
}
