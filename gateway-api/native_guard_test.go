package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

// Claude Code와 Codex의 요청도 콘솔에서 저장한 가드레일로 검사한다.
func TestNativeUsesSavedGuardrails(t *testing.T) {
	saved := makeGuards(t,
		guardrailItem{Name: "금지어", Method: "word", Values: []string{"인수합병"}, Action: actBlock},
		guardrailItem{Name: "거래처", Method: "word", Values: []string{"한빛상사", "user", "message", "text"}, Action: actMask},
		guardrailItem{Name: "프로젝트", Method: "word", Values: []string{"팔콘"}, Action: actLog},
	)
	var sent string
	var rules guards
	var failure error
	baseURL, logs := startNativeGateway(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		sent = string(body)
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/responses") {
			io.WriteString(w, `{"object":"response","usage":{"input_tokens":1,"output_tokens":1}}`)
			return
		}
		io.WriteString(w, `{"type":"message","input_tokens":1,"usage":{"input_tokens":1,"output_tokens":1}}`)
	}, nil, func(g *gateway) {
		g.check = checkWith(func(context.Context, asker) ([]rule, error) { return rules, failure }, nil, nil, nil)
		g.pickAlias = func(_ context.Context, req chatRequest) routeDecision {
			if _, hasMax := req.fields["max_completion_tokens"]; hasMax {
				return routeDecision{Alias: "prism-claude", Difficulty: "hard", Reason: "test"}
			}
			return routeDecision{Alias: "prism-codex", Difficulty: "hard", Reason: "test"}
		}
	})
	post := func(path, body string) (int, string) {
		t.Helper()
		sent = ""
		req, _ := http.NewRequest("POST", baseURL+path, strings.NewReader(body))
		req.Header.Set("x-api-key", "prism-key")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		out, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(out)
	}
	claude := `{"model":"prism-auto","max_tokens":10,"messages":[{"role":"user","content":[{"type":"text","text":"%s"}]},
		{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"cmd":"grep %[1]s"}}]}]}`
	codex := `{"model":"prism-auto","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"%s"}]},
		{"type":"local_shell_call","action":{"type":"exec","command":["grep","%[1]s"]}}]}`

	for path, body := range map[string]string{"/v1/messages": claude, "/v1/messages/count_tokens": claude, "/v1/responses": codex} {
		t.Run(path, func(t *testing.T) {
			hasLog := path != "/v1/messages/count_tokens"
			rules, failure = saved, nil

			if status, out := post(path, fmt.Sprintf(body, "인수합병 일정")); status != 400 || sent != "" || !strings.Contains(out, "지난 대화에 남아") {
				t.Errorf("막지 않음: %d %s", status, out)
			}
			if hasLog {
				if e := nextLog(t, logs); e.ErrorCode != "personal_info_blocked" || e.PersonalInfo["금지어"] != 1 {
					t.Errorf("막은 기록 = %+v", e)
				}
			}

			status, out := post(path, fmt.Sprintf(body, "한빛상사 팔콘"))
			if status != 200 || strings.Contains(sent, "한빛상사") || strings.Count(sent, "[거래처_1] 팔콘") != 2 {
				t.Errorf("가리지 않음: %d %s\n보낸 것 %s", status, out, sent)
			}
			// 관리자가 정한 단어가 요청의 형식을 바꾸지 않는다
			if !strings.Contains(sent, `"role":"user"`) || !strings.Contains(sent, `"text":"[거래처_1]`) || !json.Valid([]byte(sent)) {
				t.Errorf("형식이 바뀜: %s", sent)
			}
			if hasLog {
				if e := nextLog(t, logs); e.PersonalInfo["거래처"] != 1 || e.LoggedInfo["프로젝트"] != 1 {
					t.Errorf("기록 = %v %v", e.PersonalInfo, e.LoggedInfo)
				}
			}

			failure = errors.New("DB 고장")
			if status, out := post(path, fmt.Sprintf(body, "안녕")); status != 503 || sent != "" {
				t.Errorf("설정을 읽지 못했는데 보냄: %d %s", status, out)
			}
			if hasLog {
				nextLog(t, logs)
			}
		})
	}
}

func TestNativeContentPlaces(t *testing.T) {
	g := makeGuards(t, guardrailItem{Name: "단어", Method: "word", Values: []string{"abc"}, Action: actMask})
	for _, tt := range []struct{ in, want string }{
		{`[{"type":"abc","source":{"type":"text","data":"문서 abc"}}]`, `[{"type":"abc","source":{"type":"text","data":"문서 [단어_1]"}}]`},
		{`[{"source":{"type":"base64","data":"xxabcxx="}}]`, `[{"source":{"type":"base64","data":"xxabcxx="}}]`},
		{`[{"type":"abc","output":[{"stdout":"abc","stderr":""}]}]`, `[{"type":"abc","output":[{"stdout":"[단어_1]","stderr":""}]}]`},
	} {
		fields := map[string]json.RawMessage{"input": json.RawMessage(tt.in)}
		if _, err := maskFields(fields, g); err != nil || string(fields["input"]) != tt.want {
			t.Errorf("%s\n결과 %s %v\n기대 %s", tt.in, fields["input"], err, tt.want)
		}
	}
}

// 코딩 도구의 요청에는 시각이 많다. 카드번호로 잘못 보면 작업이 멈춘다.
func TestTimestampsAreNotCards(t *testing.T) {
	start := time.Date(2026, 12, 30, 15, 42, 0, 0, time.UTC)
	wrong := 0
	for i := range 5000 {
		at := start.Add(time.Duration(i) * 7919 * time.Millisecond)
		for _, layout := range []string{"2006-01-02 15:04:05", "2006-01-02 15:04:05.00", "[2006/01/02 15:04:05.0]", "20060102-150405"} {
			if found := defaultGuards.find(at.Format(layout), "", true); len(found) > 0 {
				if wrong++; wrong < 5 {
					t.Errorf("%s를 %s로 봄", at.Format(layout), found[0].Kind)
				}
			}
		}
	}
	if wrong > 0 {
		t.Errorf("모두 %d건", wrong)
	}
}
