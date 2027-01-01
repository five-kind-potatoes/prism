package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestPromptCacheMarks(t *testing.T) {
	long := strings.Repeat("회사 규정 ", 200)
	system, user, answer := `{"role":"system","content":"`+long+`"}`, `{"role":"user","content":"질문"}`, `{"role":"assistant","content":"답"}`
	tool := `,"tools":[{"type":"function","function":{"name":"f"}},{"type":"function","function":{"name":"g"}}]`
	tests := []struct {
		name, messages, more string
		repeats              bool
		want                 string // 표시한 곳
	}{
		{"처음 보낸 지시문", system + "," + user, "", false, ""},
		{"다시 보낸 지시문", system + "," + user, "", true, "system"},
		{"이어지는 대화", system + "," + user + "," + answer + "," + user, "", false, "message"},
		{"다시 보낸 지시문의 대화", system + "," + user + "," + answer + "," + user, "", true, "system message"},
		{"짧은 대화", user + "," + answer + "," + user, "", false, ""},
		{"지시문 없이 다시 보낸 도구", user, tool, true, "tool"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req, err := parseChat([]byte(`{"model":"a","messages":[` + tt.messages + `]` + tt.more + `}`))
			if err != nil {
				t.Fatal(err)
			}
			req.repeats = tt.repeats
			body, _, err := req.claudeBody(model{Name: "claude-x"})
			if err != nil {
				t.Fatal(err)
			}
			type marked struct {
				CacheControl *struct{ Type string } `json:"cache_control"`
			}
			var out struct {
				System   json.RawMessage
				Tools    []marked
				Messages []struct{ Content []marked }
			}
			json.Unmarshal(body, &out)
			var got []string
			if strings.Contains(string(out.System), `"cache_control":{"type":"ephemeral"}`) {
				got = append(got, "system")
			}
			if n := len(out.Tools); n > 0 && out.Tools[n-1].CacheControl != nil {
				got = append(got, "tool")
			}
			if last := out.Messages[len(out.Messages)-1].Content; last[len(last)-1].CacheControl != nil {
				got = append(got, "message")
			}
			if strings.Join(got, " ") != tt.want || strings.Count(string(body), "cache_control") != len(got) {
				t.Errorf("표시한 곳 = %v, 기대값 %q", got, tt.want)
			}
		})
	}
}

func TestPromptSeen(t *testing.T) {
	store, server := newTestStore(t)
	fields := func(system string) map[string]json.RawMessage {
		messages, _ := json.Marshal([]object{{"role": "system", "content": system}, {"role": "user", "content": newRequestID()}})
		return map[string]json.RawMessage{"messages": messages}
	}
	seen := func(system string, m model) bool { return promptSeen(t.Context(), store, m, fields(system)) }
	long, m := strings.Repeat("규정 ", 300), model{Provider: "anthropic", Name: "a"}
	if seen(long, m) || !seen(long, m) {
		t.Error("두 번째부터 본 것으로 쳐야 한다")
	}
	if seen(long+"!", m) || seen(long, model{Provider: "anthropic", Name: "b"}) {
		t.Error("지시문이나 모델이 다른데 본 것으로 쳤다")
	}
	if seen("짧음", m) || seen("짧음", m) {
		t.Error("짧은 지시문은 기억시키지 않는다")
	}
	server.FastForward(promptCacheLife + time.Second)
	if seen(long, m) {
		t.Error("5분이 지났는데 본 것으로 쳤다")
	}
	server.Close()
	if seen(long, m) || promptSeen(t.Context(), nil, m, fields(long)) {
		t.Error("Redis가 없으면 처음 보는 것으로 친다")
	}
}
