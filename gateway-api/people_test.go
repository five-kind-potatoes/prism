package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// fakePeople은 정해 둔 이름과 주소만 찾는다.
func fakePeople(asked *[]string) findPeople {
	return func(_ context.Context, texts []string) ([][]foundNumber, error) {
		*asked = append(*asked, texts...)
		found := make([][]foundNumber, len(texts))
		for i, text := range texts {
			for _, one := range [][2]string{{"박지훈", kindName}, {"테헤란로 12", kindAddress}} {
				if at := strings.Index(text, one[0]); at >= 0 {
					found[i] = append(found[i], foundNumber{Kind: one[1], Start: at, End: at + len(one[0])})
				}
			}
		}
		return found, nil
	}
}

func TestPeople(t *testing.T) {
	name := guardrailItem{Name: "이름", BuiltIn: "name", Method: "shape", Action: actMask}
	address := guardrailItem{Name: "주소", BuiltIn: "address", Method: "shape", Action: actBlock}
	phone := guardrailItem{Name: "전화번호", BuiltIn: "phone", Method: "shape", Action: actMask}
	skipped := name
	skipped.Skips = []string{"박지훈"}
	tests := []struct {
		title    string
		items    []guardrailItem
		in, want string
		isAsked  bool
		blocked  string
	}{
		{"가리기", []guardrailItem{name, phone}, "박지훈 팀장 010-1234-5678", "[이름_1] 팀장 [전화번호_1]", true, ""},
		{"막기", []guardrailItem{name, address}, "박지훈, 테헤란로 12", "", true, "주소 1건"},
		{"담지 않은 종류는 그대로", []guardrailItem{name}, "테헤란로 12", "테헤란로 12", true, ""},
		{"제외할 값", []guardrailItem{skipped}, "박지훈 팀장", "박지훈 팀장", true, ""},
		{"안 담으면 묻지 않음", []guardrailItem{phone}, "박지훈 팀장", "박지훈 팀장", false, ""},
	}
	for _, tt := range tests {
		t.Run(tt.title, func(t *testing.T) {
			var asked []string
			rules := makeGuards(t, tt.items...)
			check := checkWith(func(context.Context, asker) ([]rule, error) { return rules, nil }, nil, fakePeople(&asked), nil)
			body, _ := json.Marshal(object{"model": "a", "messages": []object{{"role": "user", "content": tt.in}}})
			req, err := parseChat(body)
			if err != nil {
				t.Fatal(err)
			}
			_, err = check(t.Context(), &req)
			var blocked errBlocked
			if tt.blocked != "" {
				if !errors.As(err, &blocked) || !strings.Contains(err.Error(), tt.blocked) {
					t.Fatalf("오류 = %v", err)
				}
			} else if err != nil || !strings.Contains(string(req.fields["messages"]), `"`+tt.want+`"`) {
				t.Errorf("%v, %s", err, req.fields["messages"])
			}
			if (len(asked) > 0) != tt.isAsked || len(asked) > 1 { // "user" 같은 형식은 묻지 않는다
				t.Errorf("물은 글 = %q", asked)
			}
			for _, r := range rules {
				if r.people != nil {
					t.Error("다른 요청과 함께 쓰는 항목에 찾은 이름이 남았다")
				}
			}
		})
	}
}

func TestPeopleFinder(t *testing.T) {
	answer, status := "", http.StatusOK
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		io.WriteString(w, answer)
	}))
	defer server.Close()
	ask := newPeopleFinder(server.URL)

	answer = `{"found":[[{"kind":"name","start":0,"end":9}]]}`
	found, err := ask(t.Context(), []string{"박지훈 팀장"})
	if err != nil || len(found) != 1 || found[0][0] != (foundNumber{Kind: kindName, Start: 0, End: 9}) {
		t.Fatalf("%v, %v", found, err)
	}
	// 이상한 답을 믿으면 이름이 그대로 나가거나 서버가 멈춘다
	for _, answer = range []string{`{}`, `{"found":[]}`, `{"found":[[{"kind":"name","start":0,"end":99}]]}`, `{"found":[[{"kind":"x","start":0,"end":3}]]}`, `멈춤`} {
		if _, err := ask(t.Context(), []string{"박지훈 팀장"}); err == nil {
			t.Errorf("%s를 받아들였다", answer)
		}
	}
	answer, status = `{"found":[[]]}`, http.StatusInternalServerError
	if _, err := ask(t.Context(), []string{"가"}); err == nil {
		t.Error("서버 오류를 통과시켰다")
	}
	rules := makeGuards(t, guardrailItem{Name: "이름", BuiltIn: "name", Method: "shape", Action: actMask})
	fields := map[string]json.RawMessage{"input": json.RawMessage(`"박지훈"`)}
	if _, err := rules.withPeople(t.Context(), fields, ask); err == nil {
		t.Error("검사하지 못한 요청을 통과시켰다")
	}
	// 보안 모델을 두지 않은 곳에서는 이름과 기밀 질문을 건너뛰고 나머지만 검사한다
	rules = makeGuards(t,
		guardrailItem{Name: "이름", BuiltIn: "name", Method: "shape", Action: actBlock},
		guardrailItem{Name: "기밀 질문", BuiltIn: "confidential", Method: "shape", Action: actLog},
		guardrailItem{Name: "전화번호", BuiltIn: "phone", Method: "shape", Action: actMask})
	check := checkWith(func(context.Context, asker) ([]rule, error) { return rules, nil }, nil, newPeopleFinder(""), newQuestionScorer(""))
	fields["input"] = json.RawMessage(`"박지훈 010-1234-5678"`)
	m, err := check(t.Context(), &chatRequest{fields: fields})
	if err != nil || m.Confidential != nil || m.Counts[kindPhone] != 1 {
		t.Errorf("%+v, %v", m, err)
	}
	if sent := string(fields["input"]); !strings.Contains(sent, "박지훈") || strings.Contains(sent, "010-1234") {
		t.Error(sent)
	}
}
