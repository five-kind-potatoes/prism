package main

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTryGuardrails(t *testing.T) {
	const items = `"items":[
		{"name":"사내 과제","built_in":null,"method":"ai","find_values":["과제를 묻는 질문"],"extra_examples":[],"skip_values":[],"action":"block","message":""},
		{"name":"전화번호","built_in":"phone","method":"shape","find_values":[],"extra_examples":[],"skip_values":[],"action":"mask","message":""},
		{"name":"금지어","built_in":null,"method":"word","find_values":["인수합병"],"extra_examples":[],"skip_values":[],"action":"block","message":"빼고 질문"}]`
	tests := []struct {
		name, body string
		status     int
		want       []string
	}{
		{"가림", `{"text":"전화 0[1]0-1234-5678입니다",` + items + `}`, 200,
			[]string{`전화번호가 있어 가린 뒤 LLM에 보냈습니다. 답변에는 원래 값으로 보입니다`, `"result":"mask"`, `"sent":"전화 [전화번호_1]입니다"`, `{"text":"0[1]0-1234-5678","item":1}`, `{"text":"전화 ","item":null}`}},
		{"막음", `{"text":"인수합병 010-1234-5678",` + items + `}`, 200, []string{`"result":"block"`, `{"text":"인수합병","item":2}`, `"sent":""`, "빼고 질문"}},
		{"그대로", `{"text":"안녕",` + items + `}`, 200, []string{`"result":"pass"`, `"sent":"안녕"`}},
		{"JSON 문장", `{"text":"{\"전화\":\"010-1234-5678\"}",` + items + `}`, 200, []string{`[전화번호_1]`}},
		{"틀린 정규식", `{"text":"a","items":[{"name":"번호","method":"regex","find_values":["("],"action":"mask"}]}`, 400, []string{"번호: 검사할 수 없는"}},
		{"긴 문장", `{"text":"` + strings.Repeat("가", 2001) + `"}`, 400, []string{"2000자"}},
		{"형식 오류", `[`, 400, nil},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			tryGuardrails(w, httptest.NewRequest("POST", "/v1/guardrails/try", strings.NewReader(tt.body)))
			if w.Code != tt.status {
				t.Fatalf("응답 = %d %s", w.Code, w.Body)
			}
			for _, want := range tt.want {
				if !strings.Contains(w.Body.String(), want) {
					t.Errorf("%s가 없다: %s", want, w.Body)
				}
			}
		})
	}
}
