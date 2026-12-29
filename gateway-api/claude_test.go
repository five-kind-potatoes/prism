package main

import (
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"
)

func sameJSON(t *testing.T, got []byte, want string) {
	t.Helper()
	var g, w any
	if err := json.Unmarshal(got, &g); err != nil {
		t.Fatalf("JSON이 아니다: %s", got)
	}
	if err := json.Unmarshal([]byte(want), &w); err != nil {
		t.Fatalf("기대값이 JSON이 아니다: %v", err)
	}
	if !reflect.DeepEqual(g, w) {
		t.Errorf("결과   = %s\n기대값 = %s", got, want)
	}
}

func toClaude(t *testing.T, body string) ([]byte, []string, error) {
	t.Helper()
	req, err := parseChat([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	return req.claudeBody(model{Name: "claude-x"})
}

func TestClaudeRequest(t *testing.T) {
	tests := []struct{ name, in, want, ignored string }{
		{
			"기본값", `{"model":"a","messages":[{"role":"user","content":"안녕"}],"prism":{"task":"t"},"stop":null}`,
			`{"model":"claude-x","max_tokens":16000,"messages":[{"role":"user","content":[{"type":"text","text":"안녕"}]}]}`, "",
		},
		{
			"조절용 값", `{"model":"a","stream":true,"stream_options":{"include_usage":true},"temperature":0.2,"top_p":0.9,"n":1,"stop":"끝",
				"max_tokens":10,"max_completion_tokens":20,"reasoning_effort":"minimal","response_format":{"type":"text"},"messages":[{"role":"user","name":"kim","content":"안녕"}]}`,
			`{"model":"claude-x","stream":true,"max_tokens":20,"stop_sequences":["끝"],"output_config":{"effort":"low"},
				"messages":[{"role":"user","content":[{"type":"text","text":"안녕"}]}]}`, "messages.name,temperature,top_p",
		},
		{
			"도구를 두 개 호출한 대화", `{"model":"a","messages":[
				{"role":"system","content":"친절하게"},{"role":"developer","content":[{"type":"text","text":"짧게"}]},
				{"role":"user","content":"연차는?"},
				{"role":"assistant","content":null,"refusal":null,"tool_calls":[
					{"id":"c1","type":"function","function":{"name":"get_leave","arguments":"{\"employee\":\"kim\"}"}},
					{"id":"c2","type":"function","function":{"name":"today","arguments":""}}]},
				{"role":"tool","tool_call_id":"c1","content":"7일"},{"role":"tool","tool_call_id":"c2","content":""},
				{"role":"user","content":"고마워"}],
				"tools":[{"type":"function","function":{"name":"get_leave","description":"연차 조회","strict":true,"parameters":{"type":"object","properties":{"employee":{"type":"string"}}}}},
					{"type":"function","function":{"name":"today"}}],
				"tool_choice":"required","parallel_tool_calls":false}`,
			`{"model":"claude-x","max_tokens":16000,"system":"친절하게\n\n짧게","messages":[
				{"role":"user","content":[{"type":"text","text":"연차는?"}]},
				{"role":"assistant","content":[{"type":"tool_use","id":"c1","name":"get_leave","input":{"employee":"kim"}},{"type":"tool_use","id":"c2","name":"today","input":{}}]},
				{"role":"user","content":[{"type":"tool_result","tool_use_id":"c1","content":[{"type":"text","text":"7일"}]},{"type":"tool_result","tool_use_id":"c2"},{"type":"text","text":"고마워"}]}],
				"tools":[{"name":"get_leave","description":"연차 조회","strict":true,"input_schema":{"type":"object","properties":{"employee":{"type":"string"}}}},
					{"name":"today","input_schema":{"type":"object","properties":{}}}],
				"tool_choice":{"type":"any","disable_parallel_tool_use":true}}`, "",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, ignored, err := toClaude(t, tt.in)
			if err != nil {
				t.Fatal(err)
			}
			sameJSON(t, got, tt.want)
			if strings.Join(ignored, ",") != tt.ignored {
				t.Errorf("뺀 항목 = %v", ignored)
			}
		})
	}
}

func TestClaudeToolChoice(t *testing.T) {
	for in, want := range map[string]string{
		`"auto"`: `{"type":"auto"}`, `"none"`: `{"type":"none"}`, `"required"`: `{"type":"any"}`,
		`{"type":"function","function":{"name":"f"}}`: `{"type":"tool","name":"f"}`,
	} {
		got, err := claudeToolChoice(json.RawMessage(in), true)
		if err != nil {
			t.Fatal(err)
		}
		data, _ := json.Marshal(got)
		sameJSON(t, data, want)
	}
}

func TestClaudeRejectsUnsupported(t *testing.T) {
	url, logs := startGateway(t, func(http.ResponseWriter, *http.Request) {
		t.Error("바꿀 수 없는 요청이 LLM까지 전달됐다")
	}, time.Second)
	user := `"messages":[{"role":"user","content":"안녕"}]`
	for name, rest := range map[string]string{
		"답변 여러 개":  user + `,"n":2`,
		"JSON 형식":  user + `,"response_format":{"type":"json_object"}`,
		"모르는 항목":   user + `,"temprature":1`,
		"이미지":      `"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"x"}}]}]`,
		"빈 질문":     `"messages":[{"role":"user","content":" "}]`,
		"모르는 역할":   `"messages":[{"role":"robot","content":"안녕"}]`,
		"다른 종류 도구": user + `,"tools":[{"type":"custom","custom":{"name":"x"}}]`,
		"깨진 도구 인자": `"messages":[{"role":"assistant","tool_calls":[{"id":"c","function":{"name":"f","arguments":"{"}}]}]`,
	} {
		t.Run(name, func(t *testing.T) {
			resp := ask(t, t.Context(), url, `{"model":"claude",`+rest+`}`)
			body, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != 400 || !strings.Contains(string(body), "unsupported_parameter") {
				t.Errorf("응답 = %d %s", resp.StatusCode, body)
			}
		})
	}
	if len(logs) != 0 {
		t.Error("LLM을 호출하지 않은 요청이 기록됐다")
	}
}

// 두 공급사가 자기 형식으로 같은 내용을 답하면, 서비스는 같은 답변을 받아야 한다.
func TestSameAnswerFromBothProviders(t *testing.T) {
	const text = `{"role":"assistant","content":"안녕"}`
	const tools = `{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"f","arguments":"{\"a\":1}"}},{"id":"c2","type":"function","function":{"name":"g","arguments":"{}"}}]}`
	tests := []struct {
		name, openai, claude, message, finish string
	}{
		{
			"글",
			`{"choices":[{"message":` + text + `,"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":4}}}`,
			`{"content":[{"type":"thinking","thinking":""},{"type":"text","text":"안녕"}],"stop_reason":"end_turn","usage":{"input_tokens":6,"cache_read_input_tokens":4,"output_tokens":5}}`,
			text, "stop",
		},
		{
			"도구 두 개",
			`{"choices":[{"message":` + tools + `,"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":4}}}`,
			`{"content":[{"type":"tool_use","id":"c1","name":"f","input":{"a":1}},{"type":"tool_use","id":"c2","name":"g","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":6,"cache_read_input_tokens":4,"output_tokens":5}}`,
			tools, "tool_calls",
		},
	}
	for _, tt := range tests {
		for alias, llm := range map[string]string{"prism-fake": tt.openai, "claude": tt.claude} {
			t.Run(tt.name+"/"+alias, func(t *testing.T) {
				url, logs := startGateway(t, func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, llm) }, time.Second)
				resp := ask(t, t.Context(), url, strings.Replace(question, "prism-fake", alias, 1))
				var got struct {
					Choices []struct {
						Message      map[string]any `json:"message"`
						FinishReason string         `json:"finish_reason"`
					} `json:"choices"`
					Usage usage `json:"usage"`
				}
				if err := json.NewDecoder(resp.Body).Decode(&got); err != nil || len(got.Choices) != 1 {
					t.Fatalf("답변 = %+v, %v", got, err)
				}
				delete(got.Choices[0].Message, "refusal")
				message, _ := json.Marshal(got.Choices[0].Message)
				sameJSON(t, message, tt.message)
				if got.Choices[0].FinishReason != tt.finish {
					t.Errorf("끝난 이유 = %s", got.Choices[0].FinishReason)
				}
				e := nextLog(t, logs)
				if e.Usage == nil || e.Usage.PromptTokens != 10 || e.Usage.CompletionTokens != 5 || e.Usage.PromptTokensDetails.CachedTokens != 4 {
					t.Errorf("기록한 사용량 = %+v", e.Usage)
				}
			})
		}
	}
}

func TestClaudeSendsVersionAndKey(t *testing.T) {
	url, _ := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" || r.Header.Get("x-api-key") != "claude-key" || r.Header.Get("anthropic-version") == "" || r.Header.Get("Authorization") != "" {
			t.Errorf("요청 = %s %v", r.URL.Path, r.Header)
		}
		io.WriteString(w, `{"content":[],"stop_reason":"refusal","usage":{"input_tokens":1,"output_tokens":0}}`)
	}, time.Second)
	resp := ask(t, t.Context(), url, `{"model":"claude","temperature":0,"messages":[{"role":"user","content":"안녕"}]}`)
	body, _ := io.ReadAll(resp.Body)
	if resp.Header.Get("X-Prism-Ignored-Params") != "temperature" || !strings.Contains(string(body), "content_filter") {
		t.Errorf("응답 = %v %s", resp.Header, body)
	}
}

func TestClaudeUnknownStopReasonIsNotSuccess(t *testing.T) {
	url, logs := startGateway(t, func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, `{"content":[{"type":"text","text":"안"}],"stop_reason":"new_reason","usage":{"input_tokens":1,"output_tokens":2}}`)
	}, time.Second)
	if resp := ask(t, t.Context(), url, strings.Replace(question, "prism-fake", "claude", 1)); resp.StatusCode != 502 {
		t.Errorf("상태 코드 = %d", resp.StatusCode)
	}
	if e := nextLog(t, logs); e.Usage == nil || e.ErrorCode != "provider_invalid_response" {
		t.Errorf("비용이 든 요청의 사용량이 빠졌다: %+v", e)
	}
}

const claudeStart = `{"type":"message_start","message":{"id":"m","model":"claude-x","usage":{"input_tokens":6,"cache_read_input_tokens":4,"output_tokens":1}}}`

func TestClaudeStream(t *testing.T) {
	url, logs := startGateway(t, func(w http.ResponseWriter, _ *http.Request) {
		for _, event := range []string{
			claudeStart, `{"type":"ping"}`,
			`{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}`,
			`{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"비밀 생각"}}`,
			`{"type":"content_block_stop","index":0}`,
			`{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}`,
			`{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"안녕"}}`,
			`{"type":"content_block_stop","index":1}`,
			`{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"c1","name":"f","input":{}}}`,
			`{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"a\":"}}`,
			`{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"1}"}}`,
			`{"type":"content_block_stop","index":2}`,
			`{"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"c2","name":"g","input":{}}}`,
			`{"type":"content_block_stop","index":3}`,
			`{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}`,
			`{"type":"message_stop"}`,
		} {
			sendChunk(w, event)
		}
	}, time.Second)
	body, _ := io.ReadAll(ask(t, t.Context(), url, `{"model":"claude","stream":true,"messages":[{"role":"user","content":"안녕"}]}`).Body)

	if !strings.HasSuffix(string(body), "data: [DONE]\n\n") || strings.Contains(string(body), "비밀 생각") || strings.Contains(string(body), "prompt_tokens") {
		t.Errorf("응답 = %s", body)
	}
	text, finish, names, args := "", "", map[int]string{}, map[int]string{}
	for line := range strings.Lines(string(body)) {
		data, ok := strings.CutPrefix(strings.TrimSpace(line), "data: ")
		if !ok || data == "[DONE]" {
			continue
		}
		var c struct {
			Choices []struct {
				Delta struct {
					Content   string
					ToolCalls []struct {
						Index    int
						Function struct{ Name, Arguments string }
					} `json:"tool_calls"`
				}
				FinishReason string `json:"finish_reason"`
			}
		}
		if err := json.Unmarshal([]byte(data), &c); err != nil {
			t.Fatal(err)
		}
		for _, choice := range c.Choices {
			text += choice.Delta.Content
			finish += choice.FinishReason
			for _, call := range choice.Delta.ToolCalls {
				names[call.Index] += call.Function.Name
				args[call.Index] += call.Function.Arguments
			}
		}
	}
	if text != "안녕" || finish != "tool_calls" || names[0] != "f" || names[1] != "g" || args[0] != `{"a":1}` || args[1] != "{}" {
		t.Errorf("글=%q 끝난 이유=%q 도구=%v 인자=%v", text, finish, names, args)
	}
	if e := nextLog(t, logs); e.ErrorCode != "" || e.FirstTokenMS == nil || e.Usage == nil || e.Usage.PromptTokens != 10 || e.Usage.CompletionTokens != 9 {
		t.Errorf("기록 = %+v 사용량 = %+v", e, e.Usage)
	}
}

func TestStreamErrorLooksSameFromBothProviders(t *testing.T) {
	for alias, llm := range map[string][]string{
		"prism-fake": {textChunk, `{"error":{"message":"secret","code":"weird"}}`},
		"claude":     {claudeStart, `{"type":"error","error":{"type":"overloaded_error","message":"secret"}}`},
	} {
		t.Run(alias, func(t *testing.T) {
			url, logs := startGateway(t, func(w http.ResponseWriter, _ *http.Request) {
				for _, data := range llm {
					sendChunk(w, data)
				}
			}, time.Second)
			body, _ := io.ReadAll(ask(t, t.Context(), url, strings.Replace(streamQuestion, "prism-fake", alias, 1)).Body)
			if !strings.Contains(string(body), `"code":"provider_error"`) || strings.Contains(string(body), "secret") || strings.Contains(string(body), "[DONE]") {
				t.Errorf("응답 = %s", body)
			}
			if e := nextLog(t, logs); e.ErrorCode != "provider_error" {
				t.Errorf("기록 = %+v", e)
			}
		})
	}
}

func TestClaudeStreamInterrupted(t *testing.T) {
	url, logs := startGateway(t, func(w http.ResponseWriter, _ *http.Request) {
		sendChunk(w, claudeStart)
		panic(http.ErrAbortHandler)
	}, time.Second)
	body, _ := io.ReadAll(ask(t, t.Context(), url, strings.Replace(streamQuestion, "prism-fake", "claude", 1)).Body)
	if !strings.Contains(string(body), "stream_interrupted") {
		t.Errorf("응답 = %s", body)
	}
	if e := nextLog(t, logs); e.ErrorCode != "stream_interrupted" || e.Usage != nil {
		t.Errorf("기록 = %+v", e)
	}
}
