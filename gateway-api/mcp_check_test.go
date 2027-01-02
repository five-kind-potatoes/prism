package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestMCPModels는 도구에 보낼 값과 도구의 결과를 이름·주소 모델과 기밀 모델에도 묻는지 본다.
func TestMCPModels(t *testing.T) {
	people := func(action string) guardrailItem {
		return guardrailItem{Name: "이름", BuiltIn: "name", Method: "shape", Action: action}
	}
	secret := guardrailItem{Name: "기밀 질문", BuiltIn: "confidential", Method: "shape", Action: actLog}
	phone := guardrailItem{Name: "전화번호", BuiltIn: "phone", Method: "shape", Action: actMask}
	failOn := func(word string) findPeople { // 이 말이 든 글을 물으면 모델이 꺼진 것처럼 답한다
		return func(ctx context.Context, texts []string) ([][]foundNumber, error) {
			if strings.Contains(strings.Join(texts, " "), word) {
				return nil, errors.New("꺼짐")
			}
			return findHong(ctx, texts)
		}
	}
	scored := func(values map[string]float64) scoreQuestion {
		return func(_ context.Context, text string) (float64, error) {
			if v, ok := values[text]; ok {
				return v, nil
			}
			return 0, fmt.Errorf("모르는 글: %s", text)
		}
	}
	const in, out = "홍길동 연락처", "담당자 홍길동 010-1234-5678"
	tests := []struct {
		title        string
		items        []guardrailItem
		ask          findPeople
		score        scoreQuestion
		called       string // 도구가 받은 값. 비어 있으면 도구를 부르지 않아야 한다
		answer       string // 답에 있어야 하는 글
		status, code string
		names        int // 막거나 가린 이름의 수
		logged       map[string]int
		confidential float64 // 음수면 점수가 비어 있어야 한다
	}{
		{"가리기", []guardrailItem{people(actMask), phone}, findHong, nil, "[이름_1] 연락처", "담당자 [이름_1] [전화번호_1]", "ok", "", 2, nil, -1},
		{"기록만", []guardrailItem{people(actLog)}, findHong, nil, in, out, "ok", "", 0, map[string]int{"이름": 2}, -1},
		{"막기", []guardrailItem{people(actBlock)}, findHong, nil, "", "이름 1건", "blocked_guardrail", "input_personal_info_blocked", 1, nil, -1},
		{"담지 않으면 묻지 않음", []guardrailItem{phone}, failOn(""), scored(nil), in, "담당자 홍길동 [전화번호_1]", "ok", "", 0, nil, -1},
		{"보안 모델을 두지 않은 곳", []guardrailItem{people(actBlock), secret}, nil, nil, in, out, "ok", "", 0, nil, -1},
		{"입력을 못 보면 부르지 않음", []guardrailItem{people(actLog)}, failOn("연락처"), nil, "", "실행을 차단", "blocked_guardrail", "privacy_check_unavailable", 0, nil, -1},
		{"결과를 못 보면 주지 않음", []guardrailItem{people(actLog)}, failOn("담당자"), nil, in, "결과를 차단", "blocked_guardrail", "privacy_check_unavailable", 0, map[string]int{"이름": 1}, -1},
		{"기밀은 높은 점수로 한 건", []guardrailItem{secret}, nil, scored(map[string]float64{in: 0.8, out: 0.9}), in, out, "ok", "", 0, map[string]int{kindConfidential: 1}, 0.9},
		{"낮으면 점수만", []guardrailItem{secret}, nil, scored(map[string]float64{in: 0.7, out: 0.1}), in, out, "ok", "", 0, nil, 0.7},
		{"한쪽만 매겨도 남김", []guardrailItem{secret}, nil, scored(map[string]float64{out: 0.2}), in, out, "ok", "", 0, nil, 0.2},
		{"점수를 못 매겨도 보냄", []guardrailItem{secret}, nil, scored(nil), in, out, "ok", "", 0, nil, -1},
	}
	for _, tt := range tests {
		t.Run(tt.title, func(t *testing.T) {
			var called string
			rules := makeGuards(t, tt.items...)
			gw, logs := fakeMCP(t, rules, tt.ask, tt.score, func(arguments map[string]string) string {
				called = arguments["query"]
				return out
			})
			body := callMCP(gw, in)
			gw.saving.Wait()

			if called != tt.called {
				t.Errorf("도구가 받은 값 = %q", called)
			}
			if !strings.Contains(body, tt.answer) || tt.status != "ok" && strings.Contains(body, "홍길동") {
				t.Errorf("답 = %s", body)
			}
			if len(*logs) != 1 {
				t.Fatalf("기록 = %+v", *logs)
			}
			got := (*logs)[0]
			if got.Status != tt.status || got.ErrorCode != tt.code || got.PersonalInfo["이름"] != tt.names || fmt.Sprint(got.LoggedInfo) != fmt.Sprint(tt.logged) {
				t.Errorf("기록 = %+v", got)
			}
			if has := got.Confidential != nil; has != (tt.confidential >= 0) || has && *got.Confidential != tt.confidential {
				t.Errorf("점수 = %v", got.Confidential)
			}
		})
	}
}

// 점수가 늦어도 도구의 답은 먼저 나가고, 기록은 점수를 받은 뒤 저장한다.
func TestMCPDoesNotWaitForScore(t *testing.T) {
	release := make(chan struct{})
	score := func(context.Context, string) (float64, error) { <-release; return 0.9, nil }
	rules := makeGuards(t, guardrailItem{Name: "기밀 질문", BuiltIn: "confidential", Method: "shape", Action: actLog})
	gw, logs := fakeMCP(t, rules, nil, score, func(map[string]string) string { return "결과" })
	if body := callMCP(gw, "질문"); !strings.Contains(body, "결과") { // 점수를 기다리면 여기서 멈춘다
		t.Fatalf("답 = %s", body)
	}
	close(release)
	gw.saving.Wait()
	if len(*logs) != 1 || (*logs)[0].Confidential == nil {
		t.Fatalf("기록 = %+v", *logs)
	}
}

func TestMCPTexts(t *testing.T) {
	if got := valuesText(json.RawMessage(`{"limit":3,"b":["나",{"c":"다"}],"a":"가"}`)); got != "가\n나\n다" {
		t.Errorf("보낼 값 = %q", got)
	}
	parts := []json.RawMessage{
		json.RawMessage(`{"type":"text","text":"가"}`),
		json.RawMessage(`{"type":"image","data":"aGk=","mimeType":"image/png"}`),
		json.RawMessage(`{"type":"resource","resource":{"uri":"file:///a","text":"나"}}`),
	}
	if got := resultText(mcpCallResult{Content: parts}); got != "가\n나" {
		t.Errorf("결과 = %q", got)
	}
	if got := resultText(mcpCallResult{Content: parts[1:2], StructuredContent: json.RawMessage(`{"memo":"다"}`)}); got != "다" {
		t.Errorf("structuredContent = %q", got)
	}
}

// findHong은 "홍길동"만 이름으로 찾는 가짜 모델이다.
func findHong(_ context.Context, texts []string) ([][]foundNumber, error) {
	found := make([][]foundNumber, len(texts))
	for i, text := range texts {
		if at := strings.Index(text, "홍길동"); at >= 0 {
			found[i] = []foundNumber{{Kind: kindName, Start: at, End: at + len("홍길동")}}
		}
	}
	return found, nil
}

// fakeMCP는 도구가 하나인 가짜 MCP 서버와 거기에 연결한 게이트웨이를 만든다.
func fakeMCP(t *testing.T, rules []rule, ask findPeople, score scoreQuestion, tool func(map[string]string) string) (*mcpGateway, *[]mcpCallLog) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     json.RawMessage
			Method string
			Params struct{ Arguments map[string]string }
		}
		json.NewDecoder(r.Body).Decode(&req)
		result := object{}
		switch req.Method {
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
			return
		case "tools/call":
			result["content"] = []object{{"type": "text", "text": tool(req.Params.Arguments)}}
		}
		writeJSON(w, http.StatusOK, object{"jsonrpc": "2.0", "id": req.ID, "result": result})
	}))
	t.Cleanup(upstream.Close)
	logs := &[]mcpCallLog{}
	return newMCPGateway(
		func(context.Context, caller, string) ([]mcpAuthorizedServer, error) {
			return []mcpAuthorizedServer{{
				Server: mcpServer{ID: 1, Name: "crm", URL: upstream.URL, AuthType: "none", Enabled: true, TimeoutMS: 5000},
				Policy: mcpPermission{ServerID: 1, Enabled: true},
			}}, nil
		},
		func(context.Context, asker) ([]rule, error) { return rules, nil },
		func(context.Context, asker) ([]rule, error) { return rules, nil },
		ask, score,
		func(_ context.Context, entry mcpCallLog) error { *logs = append(*logs, entry); return nil },
	), logs
}

func callMCP(gw *mcpGateway, query string) string {
	body, _ := json.Marshal(object{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": object{"name": "crm__find", "arguments": object{"query": query}}})
	req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(body))
	req = req.WithContext(context.WithValue(req.Context(), callerKey{}, caller{TeamID: 1, KeyID: 2}))
	rec := httptest.NewRecorder()
	gw.handle(rec, req)
	return rec.Body.String()
}

// 입력에만 더한 가드레일로 결과를 막지 않고, 결과 가드레일을 못 읽으면 도구를 부르지 않는다.
func TestMCPChecksInputAndResultApart(t *testing.T) {
	calls := 0
	block := []rule{{Kind: kindPhone, Action: actBlock, BuiltIn: true}}
	gw, logs := fakeMCP(t, block, nil, nil, func(map[string]string) string { calls++; return "010-1234-5678" })
	gw.loadResults = func(context.Context, asker) ([]rule, error) { return nil, nil }
	if got := callMCP(gw, "010-1234-5678"); calls != 0 || !strings.Contains(got, "isError") {
		t.Errorf("입력 검사: %d번 부름, %s", calls, got)
	}
	if got := callMCP(gw, "안녕"); calls != 1 || !strings.Contains(got, "010-1234-5678") {
		t.Errorf("결과는 검사하지 않음: %d번 부름, %s", calls, got)
	}
	gw.loadResults = func(context.Context, asker) ([]rule, error) { return nil, errors.New("DB 끊김") }
	if callMCP(gw, "안녕"); calls != 1 || (*logs)[len(*logs)-1].ErrorCode != "privacy_check_unavailable" {
		t.Errorf("결과 가드레일을 못 읽었는데 도구를 부름: %d번, %+v", calls, *logs)
	}
}
