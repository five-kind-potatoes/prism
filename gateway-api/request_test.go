package main

import (
	"encoding/json"
	"testing"
)

func TestTerraNeedsNoReasoningForTools(t *testing.T) {
	if !needsNoReasoningForTools(model{Provider: "openai", Name: "gpt-6.1-terra"}) {
		t.Error("gpt-6.1-terra는 도구를 보낼 때 추론을 꺼야 한다")
	}
	if needsNoReasoningForTools(model{Provider: "openai", Name: "gpt-6.2-sol"}) {
		t.Error("gpt-6.2-sol은 추론을 끌 수 없으므로 none을 보내면 안 된다")
	}
}

func TestReasoningEffortForTools(t *testing.T) {
	luna := model{Provider: "openai", Name: "gpt-6-luna"}
	tests := []struct {
		name, extra string
		model       model
		want        string // 빈 문자열이면 항목이 없어야 한다
	}{
		{"도구가 있으면 끈다", `,"tools":[{}]`, luna, `"none"`},
		{"null은 정하지 않은 것으로 본다", `,"tools":[{}],"reasoning_effort":null`, luna, `"none"`},
		{"서비스가 정한 값은 그대로 둔다", `,"tools":[{}],"reasoning_effort":"high"`, luna, `"high"`},
		{"도구가 없으면 넣지 않는다", ``, luna, ""},
		{"다른 모델에는 넣지 않는다", `,"tools":[{}]`, model{Provider: "openai", Name: "other"}, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req, err := parseChat([]byte(`{"model":"a","messages":[{"role":"user","content":"안녕"}]` + tt.extra + `}`))
			if err != nil {
				t.Fatal(err)
			}
			body, err := req.bodyFor(tt.model)
			if err != nil {
				t.Fatal(err)
			}
			var got map[string]json.RawMessage
			if err := json.Unmarshal(body, &got); err != nil {
				t.Fatal(err)
			}
			if string(got["reasoning_effort"]) != tt.want {
				t.Errorf("reasoning_effort = %s, 원하는 값 %s", got["reasoning_effort"], tt.want)
			}
		})
	}
}
