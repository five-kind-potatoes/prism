package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestConfidential(t *testing.T) {
	item := guardrailItem{Name: "기밀 질문", BuiltIn: "confidential", Method: "shape", Action: actLog}
	phone := guardrailItem{Name: "전화번호", BuiltIn: "phone", Method: "shape", Action: actMask}
	tests := []struct {
		title  string
		items  []guardrailItem
		score  float64
		fail   error
		asked  bool
		logged int
	}{
		{"기밀", []guardrailItem{item, phone}, 0.87, nil, true, 1},
		{"애매하면 점수만", []guardrailItem{item}, 0.7, nil, true, 0},
		{"담지 않으면 묻지 않음", []guardrailItem{phone}, 0.87, nil, false, 0},
		{"모델이 꺼져도 질문은 보냄", []guardrailItem{item}, 0, errors.New("꺼짐"), true, 0},
	}
	for _, tt := range tests {
		t.Run(tt.title, func(t *testing.T) {
			var asked []string
			score := func(_ context.Context, text string) (float64, error) {
				asked = append(asked, text)
				return tt.score, tt.fail
			}
			rules := makeGuards(t, tt.items...)
			check := checkWith(func(context.Context, asker) ([]rule, error) { return rules, nil }, nil, nil, score)
			req, err := parseChat([]byte(`{"model":"a","messages":[{"role":"user","content":"지난 질문"},{"role":"user","content":"매출 010-1234-5678"}]}`))
			if err != nil {
				t.Fatal(err)
			}
			m, err := check(t.Context(), &req)
			if err != nil {
				t.Fatalf("질문이 막혔다: %v", err)
			}
			if tt.asked != (len(asked) == 1 && asked[0] == "매출 010-1234-5678") {
				t.Errorf("물은 글 = %q", asked)
			}
			if has := m.Confidential != nil; has != (tt.asked && tt.fail == nil) || has && *m.Confidential != tt.score {
				t.Errorf("점수 = %v", m.Confidential)
			}
			if m.Logged[kindConfidential] != tt.logged {
				t.Errorf("기록 = %v", m.Logged)
			}
		})
	}
}

func TestNewQuestion(t *testing.T) {
	for body, want := range map[string]string{
		`{"messages":[{"role":"user","content":"가"},{"role":"assistant","content":"나"},{"role":"user","content":"다"}]}`:      "다",
		`{"messages":[{"role":"user","content":[{"type":"text","text":"가"},{"type":"image_url","image_url":{"url":"x"}}]}]}`: "가",
		`{"messages":[{"role":"user","content":"가"},{"role":"tool","content":"나"}]}`:                                         "",
		`{"messages":[{"role":"user","content":[{"type":"tool_result","tool_use_id":"1","content":"나"}]}]}`:                  "",
		`{"input":"가"}`: "가",
		`{"input":[{"role":"user","content":[{"type":"input_text","text":"가"}]}]}`:                             "가",
		`{"input":[{"role":"user","content":"가"},{"type":"function_call_output","call_id":"1","output":"나"}]}`: "",
		`{}`: "",
	} {
		var fields map[string]json.RawMessage
		if err := json.Unmarshal([]byte(body), &fields); err != nil {
			t.Fatal(err)
		}
		if got := newQuestion(fields); got != want {
			t.Errorf("%s = %q, 원하는 값 %q", body, got, want)
		}
	}
}

func TestQuestionScorer(t *testing.T) {
	answer, status := `{"score":0.4}`, http.StatusOK
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		io.WriteString(w, answer)
	}))
	defer server.Close()
	score := newQuestionScorer(server.URL)
	if got, err := score(t.Context(), "가"); err != nil || got != 0.4 {
		t.Fatalf("%v, %v", got, err)
	}
	for _, answer = range []string{`{}`, `{"score":1.2}`, `멈춤`} { // 틀린 점수는 DB에 저장되지 않아 기록이 통째로 빠진다
		if _, err := score(t.Context(), "가"); err == nil {
			t.Errorf("%s를 받아들였다", answer)
		}
	}
	status = http.StatusServiceUnavailable
	if _, err := score(t.Context(), "가"); err == nil {
		t.Error("서버 오류를 받아들였다")
	}
}
